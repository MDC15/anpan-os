import { test, expect, describe, spyOn, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INSTANCE_ID } from "../src/lib/instance";
import { UpdateError, describeHolder, withUpdateLock, type LatestRelease } from "../src/lib/self-update";
import { WebUpdate, type WebUpdateDeps } from "../src/lib/web-update";
import { describeProgress, followUpdate, worthFollowing, type UpdateStatus } from "../src/public/app/lib/follow-update";

/**
 * "Update now" answered only once the whole binary had downloaded. Behind Nginx Proxy
 * Manager, which gives up on an answer after 60 seconds, the page said "Update failed" while
 * the server went on downloading and holding the update lock, so `anpan-os --upgrade` was
 * refused too. The request now answers once the lock is held, and the page follows the
 * update's status. Nothing here touches GitHub, a real binary or the service.
 */

const quiet = spyOn(console, "error").mockImplementation(() => {});
const root = mkdtempSync(join(tmpdir(), "anpan-webupdate-"));
afterAll(() => { quiet.mockRestore(); rmSync(root, { recursive: true, force: true }); });

const release: LatestRelease = { version: "9.9.9", notes: "", asset: "a", binaryUrl: "https://x/bin", sha256Url: "https://x/sum" };

/** A download the test moves along by hand. */
function controllableDownload() {
  let report!: (received: number, total: number | null) => void;
  let finish!: () => void;
  let failWith!: (e: Error) => void;
  const download: WebUpdateDeps["download"] = (_release, onProgress) => {
    report = onProgress;
    return new Promise((resolve, reject) => {
      finish = () => resolve(new Uint8Array([1, 2, 3]));
      failWith = reject;
    });
  };
  return {
    download,
    progress: (received: number, total: number | null) => report(received, total),
    finish: () => finish(),
    fail: (e: Error) => failWith(e),
  };
}

function updater(overrides: Partial<WebUpdateDeps> = {}) {
  const target = join(mkdtempSync(join(root, "bin-")), "anpan-os");
  const restarts: string[][] = [];
  const installs: Uint8Array[] = [];
  const dl = controllableDownload();
  const update = new WebUpdate({
    lookUp:  async () => release,
    download: dl.download,
    install: async bytes => { installs.push(bytes); },
    withLock: fn => withUpdateLock(fn, target),
    restartCommand: () => ["systemctl", "restart", "anpan-os"],
    restart: async argv => { restarts.push(argv); return null; },
    currentVersion: "1.0.0",
    ...overrides,
  });
  return { update, dl, restarts, installs, target };
}

/** Let queued promise callbacks run. */
const settle = () => Bun.sleep(5);

describe("WebUpdate", () => {
  test("answers once the lock is held, before the download ends, and reports its progress", async () => {
    const { update, dl, restarts, installs } = updater();
    expect(update.status().phase).toBe("idle");

    const started = await update.start();
    expect(started).toEqual({ ok: true, status: expect.objectContaining({ phase: "downloading", instance: INSTANCE_ID }) });

    await settle();
    dl.progress(40, 100);
    expect(update.status()).toMatchObject({ phase: "downloading", version: "9.9.9", received: 40, total: 100 });
    expect(installs).toHaveLength(0);

    dl.finish();
    await settle();
    expect(installs).toHaveLength(1);
    expect(update.status().phase).toBe("restarting");
    expect(restarts).toEqual([["systemctl", "restart", "anpan-os"]]);
  });

  test("the restart runs after the lock is let go, and a refusal is the update's failure", async () => {
    let lockHeldAtRestart = null as boolean | null;
    const { update, dl, target } = updater({
      restart: async () => {
        lockHeldAtRestart = (await Array.fromAsync(new Bun.Glob(".anpan-os-update.lock").scan({ cwd: join(target, ".."), onlyFiles: false }))).length > 0;
        return "systemctl restart anpan-os refused: Access denied";
      },
    });
    await update.start();
    await settle();
    dl.finish();
    await settle();
    expect(lockHeldAtRestart).toBe(false);
    // Left at "restarting", a page opened later would follow it and show the refusal again.
    expect(update.status()).toMatchObject({
      phase: "failed",
      error: "The new version is installed, but anpan-os did not restart: systemctl restart anpan-os refused: Access denied",
    });
  });

  test("a click during the restart follows it rather than starting another update", async () => {
    let refuse!: (reason: string) => void;
    const { update, dl, installs } = updater({ restart: () => new Promise(r => { refuse = r; }) });
    await update.start();
    await settle();
    dl.finish();
    await settle();
    expect(update.status().phase).toBe("restarting");
    expect(await update.start()).toEqual({ ok: true, status: expect.objectContaining({ phase: "restarting" }) });
    refuse("Access denied");
    await settle();
    expect(update.status().phase).toBe("failed");
    expect(installs).toHaveLength(1);
  });

  test("a second request while the first learns the lock is held gets the same refusal", async () => {
    const { update, target } = updater();
    let release!: () => void;
    const cli = withUpdateLock(() => new Promise<void>(r => { release = r; }), target);
    await settle();
    const first = update.start();
    // Asked while the refusal is being described: nothing has started, so nothing to follow.
    expect(update.status().phase).toBe("idle");
    const [a, b] = await Promise.all([first, update.start()]);
    expect(a.ok).toBe(false);
    expect(b).toEqual(a);
    expect(update.status().phase).toBe("idle");
    release();
    await cli;
  });

  test("a second click while one runs follows it rather than starting another", async () => {
    const { update, dl } = updater();
    await update.start();
    await settle();
    dl.progress(10, 100);
    const again = await update.start();
    expect(again).toEqual({ ok: true, status: expect.objectContaining({ phase: "downloading", received: 10 }) });
    dl.finish();
    await settle();
  });

  test("an upgrade run from the command line holds the lock: 409 naming it, and nothing changes here", async () => {
    const { update, target } = updater();
    let release!: () => void;
    const cli = withUpdateLock(() => new Promise<void>(r => { release = r; }), target);
    await settle();

    const refused = await update.start();
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.httpStatus).toBe(409);
    expect(refused.error).toMatch(/^An update is already in progress \(process \d+, started less than a minute ago\)\. Wait for it to finish\.$/);
    expect(update.status().phase).toBe("idle");

    release();
    await cli;
  });

  test("a failed download is reported through the status, and nothing is installed", async () => {
    const { update, dl, installs, restarts } = updater();
    await update.start();
    await settle();
    dl.fail(new UpdateError("Download interrupted after 40 bytes: reset", 502));
    await settle();
    expect(update.status()).toMatchObject({ phase: "failed", error: "Download interrupted after 40 bytes: reset" });
    expect(installs).toHaveLength(0);
    expect(restarts).toHaveLength(0);
    expect(update.running).toBe(false);
  });

  test("the lock is let go when it ends, so the next update can start", async () => {
    const { update, dl } = updater();
    await update.start();
    await settle();
    dl.fail(new Error("boom"));
    await settle();
    const next = await update.start();
    expect(next.ok).toBe(true);
  });

  test("with no service to restart, it says the update is installed", async () => {
    const { update, dl, restarts } = updater({ restartCommand: () => null });
    await update.start();
    await settle();
    dl.finish();
    await settle();
    expect(update.status().phase).toBe("installed");
    expect(restarts).toHaveLength(0);
  });
});

describe("describeHolder", () => {
  test("names the process and how long ago it started", async () => {
    const target = join(mkdtempSync(join(root, "holder-")), "anpan-os");
    let release!: () => void;
    const held = withUpdateLock(() => new Promise<void>(r => { release = r; }), target);
    await settle();
    const lockDir = join(target, "..", ".anpan-os-update.lock");
    expect(await describeHolder(lockDir)).toBe(` (process ${process.pid}, started less than a minute ago)`);
    expect(await describeHolder(lockDir, Date.now() + 61_000)).toBe(` (process ${process.pid}, started 1 minute ago)`);
    expect(await describeHolder(lockDir, Date.now() + 5 * 60_000 + 1000)).toBe(` (process ${process.pid}, started 5 minutes ago)`);
    release();
    await held;
    expect(await describeHolder(lockDir)).toBe("");   // gone
  });
});

describe("followUpdate", () => {
  const status = (s: Partial<UpdateStatus>): UpdateStatus => ({
    phase: "downloading", version: "9.9.9", received: 0, total: 100, error: null, instance: "old", current: "1.0.0", ...s,
  });

  /** Follows against a server that answers `answers[i]` on the i-th ask, then its last answer for good. */
  async function follow(answers: (UpdateStatus | null)[], withinMs?: number, health: (second: number) => string | null = () => "old", withinRestartMs?: number) {
    let second = 0;
    const seen: UpdateStatus[] = [];
    const outcome = await followUpdate(status({}), s => seen.push(s), new AbortController().signal, {
      ask: async () => answers[Math.min(second - 1, answers.length - 1)] ?? null,
      probe: async () => health(second),
      sleep: async () => { second++; },
      now: () => second * 1000,
    }, withinMs, withinRestartMs);
    return { outcome, seen, second };
  }

  test("reports each status, through the restart, until the new version answers", async () => {
    const { outcome, seen } = await follow([
      status({ received: 50 }), status({ phase: "installing", received: 100 }), status({ phase: "restarting" }), null,
      status({ phase: "idle", instance: "new", current: "9.9.9" }),
    ]);
    expect(outcome).toEqual({ kind: "restart", before: "old" });
    expect(seen.map(s => [s.phase, s.received])).toEqual([["downloading", 0], ["downloading", 50], ["installing", 100], ["restarting", 0]]);
  });

  test("the restart limit holds when the status stops answering too", async () => {
    const { outcome, second } = await follow([status({ phase: "restarting" }), null], undefined, () => "old", 5000);
    expect(outcome?.kind).toBe("failed");
    expect(second).toBe(6);
  });

  test("after \"restarting\", nothing answering at all is a service that has not come back", async () => {
    const { outcome } = await follow([status({ phase: "restarting" }), null], undefined, () => null, 5000);
    expect(outcome).toEqual({ kind: "failed", error: "The new version is installed, but anpan-os has not come back. Check the service on the machine." });
  });

  test("a restart refused on the server is its failure, with the reason", async () => {
    const error = "The new version is installed, but anpan-os did not restart: systemctl refused";
    const { outcome } = await follow([status({ phase: "restarting" }), status({ phase: "failed", error })]);
    expect(outcome).toEqual({ kind: "failed", error });
  });

  test("the old process still there long after \"restarting\" is reported", async () => {
    const { outcome, second } = await follow([status({ phase: "restarting" })], undefined, () => "old", 5000);
    expect(outcome).toEqual({ kind: "failed", error: "The new version is installed, but anpan-os did not restart: it is still running the old process. Restart the anpan-os service on the machine." });
    expect(second).toBe(6);
  });

  test("a missed answer is not the end: it asks again", async () => {
    const { outcome } = await follow([null, null, status({ received: 70 }), status({ phase: "restarting" }), status({ instance: "new", phase: "idle", current: "9.9.9" })]);
    expect(outcome).toEqual({ kind: "restart", before: "old" });
  });

  test("another process on the new version means the restart has happened already", async () => {
    const { outcome } = await follow([null, status({ phase: "idle", instance: "new", current: "9.9.9" })]);
    expect(outcome).toEqual({ kind: "restart", before: "old" });
  });

  test("another process on some other version is not this update either", async () => {
    const { outcome } = await follow([null, status({ phase: "idle", instance: "new", current: "1.0.1" })]);
    expect(outcome).toEqual({ kind: "failed", error: "anpan-os restarted without this update: it runs v1.0.1, not v9.9.9. Try again." });
  });

  test("with the target never reported, any version but the starting one counts", async () => {
    let second = 0;
    const outcome = await followUpdate(status({ version: null }), () => {}, new AbortController().signal, {
      ask: async () => status({ version: null, phase: "idle", instance: "new", current: "1.0.1" }),
      sleep: async () => { second++; },
      now: () => second * 1000,
    });
    expect(outcome).toEqual({ kind: "restart", before: "old" });
  });

  test("another process on the old version: restarted by someone else, not updated", async () => {
    const { outcome } = await follow([status({ received: 30 }), null, status({ phase: "idle", instance: "new" })]);
    expect(outcome).toEqual({ kind: "failed", error: "anpan-os restarted without this update: it runs v1.0.0, not v9.9.9. Try again." });
  });

  test("a failure is the server's own reason", async () => {
    expect((await follow([status({ phase: "failed", error: "SHA256 mismatch" })])).outcome).toEqual({ kind: "failed", error: "SHA256 mismatch" });
  });

  test("installed without a service, and a server that is not updating at all", async () => {
    expect((await follow([status({ phase: "installed" })])).outcome).toEqual({ kind: "installed" });
    expect((await follow([status({ phase: "idle" })])).outcome).toEqual({ kind: "failed", error: "The server is not updating." });
  });

  test("a new process without the status route (an older version) is still a restart", async () => {
    // What happened on the first real try: 98.8 of 111.4 MB, then the rest of the download,
    // the install and the restart between two asks, and v0.16.2 answering 404 for the status.
    const { outcome, seen } = await follow([status({ received: 103_600_000 }), null], undefined, s => (s >= 2 ? "new" : "old"));
    expect(outcome).toEqual({ kind: "restart", before: "old" });
    expect(seen.at(-1)!.received).toBe(103_600_000);
  });

  test("no status and no other process: it keeps asking", async () => {
    const { outcome, seen } = await follow([null, null, null, status({ received: 70 }), status({ phase: "failed", error: "x" })], undefined, s => (s === 2 ? null : "old"));
    expect(outcome).toEqual({ kind: "failed", error: "x" });
    expect(seen.map(s => s.received)).toEqual([0, 70, 0]);
  });

  test("gives up on a server that stops answering", async () => {
    const { outcome, second } = await follow([null], 10_000, () => null);
    expect(outcome).toEqual({ kind: "failed", error: "The server stopped reporting on the update. Check anpan-os on the machine." });
    expect(second).toBe(10);
  });

  test("stops when the page is left", async () => {
    const controller = new AbortController();
    const outcome = await followUpdate(status({}), () => {}, controller.signal, {
      ask: async () => status({}),
      sleep: async () => { controller.abort(); },
    });
    expect(outcome).toBeNull();
  });

  test("helpers", () => {
    expect(worthFollowing(status({}))).toBe(true);
    expect(worthFollowing(status({ phase: "installing" }))).toBe(true);
    expect(worthFollowing(status({ phase: "restarting" }))).toBe(true);
    expect(worthFollowing(status({ phase: "installed" }))).toBe(true);
    expect(worthFollowing(status({ phase: "failed" }))).toBe(false);
    expect(worthFollowing(status({ phase: "idle" }))).toBe(false);
    expect(worthFollowing(null)).toBe(false);
    expect(describeProgress(81_890_918, 116_828_336)).toBe("78.1 of 111.4 MB");
    expect(describeProgress(1_048_576, null)).toBe("1.0 MB");
  });
});

describe("GET /api/system/update-status", () => {
  test("tells a signed-in page where the update is, and which process answers", async () => {
    const { createApp } = await import("../src/app");
    const { TEST_JWT, loginAs } = await import("./helpers");
    const app = createApp(TEST_JWT);
    const cookie = await loginAs();
    const get = (headers: Record<string, string>) => app.handle(new Request("http://localhost/api/system/update-status", { headers }));
    expect((await get({})).status).toBe(401);
    expect(await (await get({ cookie })).json()).toEqual({
      phase: "idle", version: null, received: 0, total: null, error: null, instance: INSTANCE_ID, current: expect.any(String),
    });
  });
});
