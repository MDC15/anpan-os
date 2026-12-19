import { test, expect, describe, beforeAll, afterAll, afterEach, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestClient, errMsg, loginAs } from "./helpers";
import { config } from "../src/config";
import { jobs, type JobSummary } from "../src/lib/jobs";
import { makeZip } from "./archive-fixtures";

/**
 * The compress and extract routes: each starts a job and answers 202 at once, so a large
 * archive never holds a request open past a proxy's timeout. The archive checks themselves
 * are tested in archives.test.ts; these pin the route's own part: the path guard, the
 * refusals answered before a job starts, and that a job's outcome is what lands on disk.
 */

let cookie: string;
let root: string;

beforeAll(async () => {
  cookie = await loginAs();
  root = mkdtempSync(join(tmpdir(), "anpan-files-archive-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

let restoreRoot: (() => void) | null = null;
afterEach(() => { restoreRoot?.(); restoreRoot = null; });

/** Narrow files.root to `dir` for one test. */
function filesRoot(dir: string): void {
  const spy = spyOn(config, "filesRoot", "get").mockReturnValue(dir);
  restoreRoot = () => spy.mockRestore();
}

/** A fresh folder for one test. */
function scratch(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

type Answer = { status: number; job?: JobSummary; error?: string };

async function post(route: "compress" | "extract", body: Record<string, unknown>): Promise<Answer> {
  const client = createTestClient();
  const files = client.api.files as unknown as Record<string, { post: (b: unknown, o: unknown) => Promise<{ data: unknown; error: { value: unknown } | null; status: number }> }>;
  const { data, error, status } = await files[route]!.post(body, { headers: { cookie } });
  if (!error) return { status, job: (data as { job: JobSummary }).job };
  const job = (error.value as { job?: JobSummary } | null)?.job;
  return job ? { status, error: errMsg(error.value), job } : { status, error: errMsg(error.value) };
}

/** Wait for a job to end and return how it ended. */
async function settle(id: string): Promise<JobSummary> {
  for (let i = 0; i < 500; i++) {
    const found = jobs.get(id);
    if (found && found.job.status !== "running") return found.job;
    await Bun.sleep(10);
  }
  throw new Error(`job ${id} did not finish`);
}

describe("compress", () => {
  test("answers 202 with a job, which writes <name>.zip beside the folder", async () => {
    const dir = scratch("c1");
    mkdirSync(join(dir, "album"));
    await Bun.write(join(dir, "album", "song.mp3"), "audio");

    const answer = await post("compress", { paths: [join(dir, "album")], dest: dir });
    expect(answer.status).toBe(202);
    expect(answer.job).toMatchObject({ kind: "compress", title: "Compress album", status: "running" });

    const job = await settle(answer.job!.id);
    expect(job.status).toBe("done");
    expect(readdirSync(dir).sort()).toEqual(["album", "album.zip"]);
  });

  test("refuses at once: a missing item, a missing destination, two items with one name", async () => {
    const dir = scratch("c2");
    mkdirSync(join(dir, "a", "x"), { recursive: true });
    mkdirSync(join(dir, "b", "x"), { recursive: true });
    expect(await post("compress", { paths: [join(dir, "nope")], dest: dir })).toMatchObject({ status: 404 });
    expect(await post("compress", { paths: [join(dir, "a")], dest: join(dir, "nope") })).toMatchObject({ status: 404 });
    expect(await post("compress", { paths: [join(dir, "a", "x"), join(dir, "b", "x")], dest: dir }))
      .toMatchObject({ status: 422, error: "Two of the items have the same name" });
    expect(await post("compress", { paths: [], dest: dir })).toMatchObject({ status: 422 });
  });

  test("the path guard refuses items and destinations outside files.root", async () => {
    const inside = scratch("c3/inside");
    const outside = scratch("c3/outside");
    await Bun.write(join(outside, "secret"), "x");
    await Bun.write(join(inside, "ok"), "x");
    symlinkSync(outside, join(inside, "link-out"));
    filesRoot(inside);

    expect(await post("compress", { paths: [join(outside, "secret")], dest: inside })).toMatchObject({ status: 403 });
    expect(await post("compress", { paths: [join(inside, "ok")], dest: outside })).toMatchObject({ status: 403 });
    // A destination reached through a link that leaves the root is refused too.
    expect(await post("compress", { paths: [join(inside, "ok")], dest: join(inside, "link-out") })).toMatchObject({ status: 403 });
    expect(readdirSync(outside)).toEqual(["secret"]);
  });
});

describe("extract", () => {
  test("answers 202 with a job, which extracts into a new folder", async () => {
    const dir = scratch("e1");
    await Bun.write(join(dir, "photos.zip"), makeZip([{ name: "a.jpg", data: "jpeg" }, { name: "b.jpg", data: "jpeg" }]));

    const answer = await post("extract", { path: join(dir, "photos.zip"), dest: dir });
    expect(answer.status).toBe(202);
    expect(answer.job).toMatchObject({ kind: "extract", title: "Extract photos.zip" });
    expect((await settle(answer.job!.id)).status).toBe("done");
    expect((await Bun.file(join(dir, "photos", "a.jpg")).text())).toBe("jpeg");
  });

  test("a zip-slip archive fails its job and writes nothing", async () => {
    const dir = scratch("e2/in");
    await Bun.write(join(dir, "evil.zip"), makeZip([{ name: "ok.txt", data: "ok" }, { name: "../../evil.txt", data: "x" }]));

    const answer = await post("extract", { path: join(dir, "evil.zip"), dest: dir });
    const job = await settle(answer.job!.id);
    expect(job.status).toBe("failed");
    expect(job.error).toContain("leads out of the folder");
    expect(readdirSync(dir)).toEqual(["evil.zip"]);
    expect(existsSync(join(dir, "..", "evil.txt"))).toBe(false);
    expect(existsSync(join(dir, "..", "..", "evil.txt"))).toBe(false);
  });

  test("refuses at once: not an archive this reads, a missing file, a missing destination", async () => {
    const dir = scratch("e3");
    await Bun.write(join(dir, "a.rar"), "rar");
    await Bun.write(join(dir, "a.zip"), makeZip([{ name: "x", data: "x" }]));
    expect(await post("extract", { path: join(dir, "a.rar"), dest: dir })).toMatchObject({ status: 422 });
    expect(await post("extract", { path: join(dir, "nope.zip"), dest: dir })).toMatchObject({ status: 404 });
    expect(await post("extract", { path: dir, dest: dir })).toMatchObject({ status: 404 });
    expect(await post("extract", { path: join(dir, "a.zip"), dest: join(dir, "nope") })).toMatchObject({ status: 404 });
  });

  test("the path guard refuses archives and destinations outside files.root", async () => {
    const inside = scratch("e4/inside");
    const outside = scratch("e4/outside");
    await Bun.write(join(outside, "x.zip"), makeZip([{ name: "x", data: "x" }]));
    await Bun.write(join(inside, "y.zip"), makeZip([{ name: "y", data: "y" }]));
    symlinkSync(join(outside, "x.zip"), join(inside, "link.zip"));
    filesRoot(inside);

    expect(await post("extract", { path: join(outside, "x.zip"), dest: inside })).toMatchObject({ status: 403 });
    expect(await post("extract", { path: join(inside, "link.zip"), dest: inside })).toMatchObject({ status: 403 });
    expect(await post("extract", { path: join(inside, "y.zip"), dest: outside })).toMatchObject({ status: 403 });
    expect(readdirSync(outside)).toEqual(["x.zip"]);
  });
});

describe("one archive job at a time", () => {
  test("a compress or extract started while another runs is refused with 409 and the running job", async () => {
    const dir = scratch("x1");
    mkdirSync(join(dir, "album"));
    await Bun.write(join(dir, "album", "song.mp3"), "audio");
    await Bun.write(join(dir, "photos.zip"), makeZip([{ name: "a.jpg", data: "jpeg" }]));

    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const running = jobs.start({ kind: "extract", title: "Extract big.zip" }, () => gate);
    if (!running.ok) throw new Error("not started");
    try {
      const refused = { status: 409, error: "Another compress or extract is running", job: { id: running.job.id } };
      expect(await post("compress", { paths: [join(dir, "album")], dest: dir })).toMatchObject(refused);
      expect(await post("extract", { path: join(dir, "photos.zip"), dest: dir })).toMatchObject(refused);
      expect(readdirSync(dir).sort()).toEqual(["album", "photos.zip"]);
    } finally {
      release();
    }
    await settle(running.job.id);

    // Once it has ended, the next one starts.
    const answer = await post("compress", { paths: [join(dir, "album")], dest: dir });
    expect(answer.status).toBe(202);
    expect((await settle(answer.job!.id)).status).toBe("done");
  });

  test("a running stack job does not hold archive jobs back", async () => {
    const dir = scratch("x2");
    await Bun.write(join(dir, "photos.zip"), makeZip([{ name: "a.jpg", data: "jpeg" }]));
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const running = jobs.start({ kind: "redeploy", title: "Redeploy x2" }, () => gate);
    if (!running.ok) throw new Error("not started");
    try {
      const answer = await post("extract", { path: join(dir, "photos.zip"), dest: dir });
      expect(answer.status).toBe(202);
      expect((await settle(answer.job!.id)).status).toBe("done");
    } finally {
      release();
    }
    await settle(running.job.id);
  });
});
