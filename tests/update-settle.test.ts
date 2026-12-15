/**
 * Settling a stack's update state after it was updated, with Docker and the registry
 * replaced by fakes.
 *
 * Nothing used to touch image_update_state after an update, so the badge and the count
 * stayed until the next sweep. These pin what replaced that: the row is settled from the
 * digest now on disk, the change reaches connected clients, and a sweep that read the old
 * digest before the pull cannot bring the badge back.
 */
import { test, expect, describe, afterEach, beforeEach, spyOn } from "bun:test";
import { updateChecker, type CheckerEvent } from "../src/lib/update-checker";
import { eq } from "drizzle-orm";
import { db } from "../src/db/index";
import { imageUpdateState } from "../src/db/schema";
import { UpdateCheckStore } from "../src/stores/update-check-store";
import { DockerClient } from "../src/lib/docker";
import * as registry from "../src/lib/registry";
import * as dockerCredentials from "../src/lib/docker-credentials";

const spies: Array<{ mockRestore: () => void }> = [];
afterEach(() => { while (spies.length) spies.pop()!.mockRestore(); });

beforeEach(async () => {
  await UpdateCheckStore.purge();
});

/** Seed one stored row as a sweep would have written it. */
async function seed(stack: string, image: string, row: { hasUpdate: boolean; localDigest: string; remoteDigest: string }) {
  const run = await UpdateCheckStore.createRun(false, 1);
  await UpdateCheckStore.putResult(run.id, { stack, image, ...row });
  await UpdateCheckStore.finishRun(run.id, "done");
}

/** The current digest on disk per image; a missing entry reads as "Docker could not say". */
function localDigests(map: Record<string, string>) {
  spies.push(spyOn(DockerClient, "getLocalDigest").mockImplementation(async image => map[image] ?? null));
}

describe("settleAfterUpdate", () => {
  test("clears an image the pull changed, and keeps one it did not change or could not read", async () => {
    await seed("app", "ghcr.io/acme/web:1", { hasUpdate: true, localDigest: "sha256:old", remoteDigest: "sha256:new" });
    await seed("app", "ghcr.io/acme/db:1",  { hasUpdate: true, localDigest: "sha256:db", remoteDigest: "sha256:db2" });
    await seed("app", "ghcr.io/acme/gone:1", { hasUpdate: true, localDigest: "sha256:g", remoteDigest: "sha256:g2" });
    await seed("other", "ghcr.io/acme/web:1", { hasUpdate: true, localDigest: "sha256:old", remoteDigest: "sha256:new" });
    localDigests({ "ghcr.io/acme/web:1": "sha256:new", "ghcr.io/acme/db:1": "sha256:db" });

    const outcome = await updateChecker.settleAfterUpdate("app");

    expect(outcome.cleared).toEqual(["ghcr.io/acme/web:1"]);
    expect(outcome.kept.sort()).toEqual(["ghcr.io/acme/db:1", "ghcr.io/acme/gone:1"]);
    const rows = await UpdateCheckStore.allState();
    const of = (stack: string, image: string) => rows.find(r => r.stack === stack && r.image === image);
    expect(of("app", "ghcr.io/acme/web:1")).toMatchObject({ hasUpdate: false, localDigest: "sha256:new", remoteDigest: "sha256:new", firstSeenAt: null });
    expect(of("app", "ghcr.io/acme/db:1")?.hasUpdate).toBe(true);
    expect(of("app", "ghcr.io/acme/gone:1")?.hasUpdate).toBe(true);
    // Another stack running the same image was not updated, so it keeps its badge.
    expect(of("other", "ghcr.io/acme/web:1")?.hasUpdate).toBe(true);
  });

  test("a pull that fetched a newer digest than the check saw still counts as up to date", async () => {
    await seed("app", "ghcr.io/acme/web:1", { hasUpdate: true, localDigest: "sha256:old", remoteDigest: "sha256:new" });
    localDigests({ "ghcr.io/acme/web:1": "sha256:newer" });

    expect((await updateChecker.settleAfterUpdate("app")).cleared).toEqual(["ghcr.io/acme/web:1"]);
    expect((await UpdateCheckStore.allState())[0]).toMatchObject({ hasUpdate: false, localDigest: "sha256:newer", remoteDigest: "sha256:newer" });
  });

  test("publishes each settled row to connected clients, as a sweep result", async () => {
    await seed("app", "ghcr.io/acme/web:1", { hasUpdate: true, localDigest: "sha256:old", remoteDigest: "sha256:new" });
    await seed("app", "ghcr.io/acme/ok:1",  { hasUpdate: false, localDigest: "sha256:ok", remoteDigest: "sha256:ok" });
    localDigests({ "ghcr.io/acme/web:1": "sha256:new", "ghcr.io/acme/ok:1": "sha256:ok" });

    const ac = new AbortController();
    const sub = updateChecker.attach(ac.signal);
    await updateChecker.settleAfterUpdate("app");
    ac.abort();

    const events: CheckerEvent[] = [];
    for await (const e of sub.events) events.push(e);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "result", result: { stack: "app", image: "ghcr.io/acme/web:1", hasUpdate: false } });
  });

  test("a Docker inspect that stalls is given up on: by its timeout, or when the job is cancelled", async () => {
    await seed("app", "ghcr.io/acme/web:1", { hasUpdate: true, localDigest: "sha256:old", remoteDigest: "sha256:new" });
    await seed("app", "ghcr.io/acme/db:1",  { hasUpdate: true, localDigest: "sha256:db", remoteDigest: "sha256:db2" });
    // Docker never answers; only the request's signal ends it, as for the real socket fetch.
    const stalled = spyOn(DockerClient, "getLocalDigest").mockImplementation((_image, signal) => new Promise(resolve => {
      signal?.addEventListener("abort", () => resolve(null), { once: true });
    }));
    spies.push(stalled);

    expect(await updateChecker.settleAfterUpdate("app", { inspectTimeoutMs: 20 })).toEqual({ cleared: [], kept: ["ghcr.io/acme/db:1", "ghcr.io/acme/web:1"] });

    const job = new AbortController();
    const settling = updateChecker.settleAfterUpdate("app", { signal: job.signal });
    await Bun.sleep(10);
    job.abort();
    // The second image is not asked about once cancelled.
    expect(await settling).toEqual({ cleared: [], kept: ["ghcr.io/acme/db:1", "ghcr.io/acme/web:1"] });
    expect(stalled).toHaveBeenCalledTimes(3);
    expect((await UpdateCheckStore.outdated())).toHaveLength(2);
  });

  test("asks Docker nothing when the stack has no update waiting", async () => {
    await seed("app", "ghcr.io/acme/ok:1", { hasUpdate: false, localDigest: "sha256:ok", remoteDigest: "sha256:ok" });
    const digest = spyOn(DockerClient, "getLocalDigest").mockResolvedValue("sha256:ok");
    spies.push(digest);

    expect(await updateChecker.settleAfterUpdate("app")).toEqual({ cleared: [], kept: [] });
    expect(digest).not.toHaveBeenCalled();
  });
});

describe("a sweep running during an update", () => {
  test("putResult drops a result whose check began before the stack settled, in the same turn as its write", async () => {
    const image = "ghcr.io/acme/web:1";
    await seed("settled", image, { hasUpdate: false, localDigest: "sha256:new", remoteDigest: "sha256:new" });
    const run = await UpdateCheckStore.createRun(true, 1);
    const checkStartedAt = Date.now();
    UpdateCheckStore.noteUpdated("settled", checkStartedAt + 1);

    const stale = { stack: "settled", image, hasUpdate: true, localDigest: "sha256:old", remoteDigest: "sha256:new" };
    expect(await UpdateCheckStore.putResult(run.id, stale, undefined, checkStartedAt)).toBeNull();
    expect((await UpdateCheckStore.stateFor("settled"))[0]).toMatchObject({ hasUpdate: false, localDigest: "sha256:new" });

    // Written before the call returns, not a microtask later: nothing can settle the stack
    // between the check and the write.
    const fresh = UpdateCheckStore.putResult(run.id, { ...stale, hasUpdate: false, localDigest: "sha256:new" }, undefined, checkStartedAt + 2);
    const stored = db.select().from(imageUpdateState).where(eq(imageUpdateState.stack, "settled")).get();
    expect(stored?.runId).toBe(run.id);
    expect(await fresh).toMatchObject({ hasUpdate: false, localDigest: "sha256:new", runId: run.id });
  });

  test("drops a result whose check began before the update settled, so the badge stays gone", async () => {
    const image = "ghcr.io/acme/web:1";
    await seed("app", image, { hasUpdate: true, localDigest: "sha256:old", remoteDigest: "sha256:new" });

    // Docker reports the old image until the pull, the new one after.
    let onDisk = "sha256:old";
    spies.push(spyOn(DockerClient, "getLocalDigest").mockImplementation(async () => onDisk));
    spies.push(spyOn(DockerClient, "listContainers").mockResolvedValue({
      ok: true,
      data: [{ Id: "c1", Names: ["/app-web-1"], Image: image, Labels: { "com.docker.compose.project": "app" } }],
    } as unknown as Awaited<ReturnType<typeof DockerClient.listContainers>>));
    spies.push(spyOn(dockerCredentials, "loadDockerCredentials").mockResolvedValue(
      undefined as unknown as Awaited<ReturnType<typeof dockerCredentials.loadDockerCredentials>>,
    ));
    // The registry answers only once the update has settled, so the sweep's local digest
    // was read before the pull.
    let answer!: () => void;
    const answered = new Promise<void>(r => { answer = r; });
    let asked!: () => void;
    const askedRegistry = new Promise<void>(r => { asked = r; });
    spies.push(spyOn(registry, "fetchRemoteDigest").mockImplementation(async () => {
      asked();
      await answered;
      return { digest: "sha256:new", usedGetFallback: false, rateLimitRemaining: null, error: null };
    }));

    const ac = new AbortController();
    const sub = updateChecker.attach(ac.signal);
    const started = await updateChecker.start({ stack: "app" });
    expect(started.started).toBe(true);

    await askedRegistry;
    onDisk = "sha256:new";                       // the update pulled the new image
    await updateChecker.settleAfterUpdate("app");
    answer();

    const events: CheckerEvent[] = [];
    for await (const e of sub.events) {
      events.push(e);
      if (e.type === "finished") break;
    }
    ac.abort();

    expect((await UpdateCheckStore.allState())[0]).toMatchObject({ hasUpdate: false, localDigest: "sha256:new" });
    // The settled row was published; the stale sweep result was not.
    const results = events.filter((e): e is Extract<CheckerEvent, { type: "result" }> => e.type === "result");
    expect(results.map(e => e.result.hasUpdate)).toEqual([false]);
  });
  test("a result written before the update settled, and left as it was, still reaches clients", async () => {
    const image = "ghcr.io/acme/web:1";
    // The badge clients have: an update was waiting.
    await seed("app", image, { hasUpdate: true, localDigest: "sha256:old", remoteDigest: "sha256:new" });

    // The sweep's check began after the pull: it reads the new image, and writes no update.
    spies.push(spyOn(DockerClient, "getLocalDigest").mockResolvedValue("sha256:new"));
    spies.push(spyOn(DockerClient, "listContainers").mockResolvedValue({
      ok: true,
      data: [{ Id: "c1", Names: ["/app-web-1"], Image: image, Labels: { "com.docker.compose.project": "app" } }],
    } as unknown as Awaited<ReturnType<typeof DockerClient.listContainers>>));
    spies.push(spyOn(dockerCredentials, "loadDockerCredentials").mockResolvedValue(
      undefined as unknown as Awaited<ReturnType<typeof dockerCredentials.loadDockerCredentials>>,
    ));
    spies.push(spyOn(registry, "fetchRemoteDigest").mockResolvedValue({ digest: "sha256:new", usedGetFallback: false, rateLimitRemaining: null, error: null }));
    // The update's settle lands between that write and its announcement. It sees no update
    // waiting, so changes (and announces) nothing itself.
    // Its answer is kept and checked after the run: an expect failing inside the worker
    // would be caught by the sweep and end the run as failed, not fail this test.
    const realProgress = UpdateCheckStore.recordProgress.bind(UpdateCheckStore);
    let settled = null as Awaited<ReturnType<typeof updateChecker.settleAfterUpdate>> | null;
    spies.push(spyOn(UpdateCheckStore, "recordProgress").mockImplementationOnce(async (...args) => {
      await realProgress(...args);
      settled = await updateChecker.settleAfterUpdate("app");
    }));

    const ac = new AbortController();
    const sub = updateChecker.attach(ac.signal);
    expect((await updateChecker.start({ stack: "app" })).started).toBe(true);
    const events: CheckerEvent[] = [];
    for await (const e of sub.events) {
      events.push(e);
      if (e.type === "finished") break;
    }
    ac.abort();

    expect(settled).toEqual({ cleared: [], kept: [] });
    const finished = events.find((e): e is Extract<CheckerEvent, { type: "finished" }> => e.type === "finished");
    expect(finished?.run.status).toBe("done");
    const results = events.filter((e): e is Extract<CheckerEvent, { type: "result" }> => e.type === "result");
    expect(results.map(e => e.result.hasUpdate)).toEqual([false]);
  });
});
