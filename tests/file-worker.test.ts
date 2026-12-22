import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { chmodSync, chownSync, existsSync, realpathSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_ARCHIVE_LIMITS, listZip } from "../src/lib/archives";
import { EnvFileError } from "../src/lib/env-files";
import { JobError } from "../src/lib/jobs";
import { currentIdentity, identityProblem, lookupIdentity } from "../src/lib/file-worker/identity";
import { fileWorkerPolicy, launchCommand, runInWorker, workerCommand, workerTimings } from "../src/lib/file-worker/client";
import {
  compressAsOwner, extractAsOwner, holdFolder, removeEnvFileAsOwner, saveEnvFileKeepingOld, trustedPathTo, writeEnvFileAsOwner, type ArchiveJob,
} from "../src/lib/file-worker/as-owner";
import { MAX_LINE_BYTES, parseHello, parseWorkerMessage, readLines, type Identity, type WorkerRequest } from "../src/lib/file-worker/protocol";
import { makeZip } from "./archive-fixtures";

/**
 * The file worker: the same binary in --file-worker mode, run as a folder's owner so the
 * kernel, not anpan-os, decides what it may touch.
 *
 * Tests run as an ordinary user and cannot switch users, so most of these run the real
 * worker as that same user (fileWorkerPolicy "always"): the protocol, both operations,
 * cancellation and the identity check are all real; only the uid change is not. The test at
 * the end does the uid change, and runs only as root.
 */

let root: string;
let dest: string;
const me = currentIdentity();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "anpan-worker-"));
  dest = join(root, "dest");
  mkdirSync(dest);
  fileWorkerPolicy.mode = "always";
});
afterEach(() => {
  fileWorkerPolicy.mode = "auto";
  workerTimings.cancelGraceMs = 30_000;
  rmSync(root, { recursive: true, force: true });
});

/** A stand-in for a job: records what it is told, and can be cancelled or refuse its commit. */
function fakeJob(opts: { refuseCommit?: boolean } = {}): ArchiveJob & { lines: string[]; commits: number; abort: AbortController } {
  const abort = new AbortController();
  const job = {
    lines: [] as string[],
    commits: 0,
    abort,
    signal: abort.signal,
    step: (s: string) => { job.lines.push(`step: ${s}`); },
    log: (s: string) => { job.lines.push(s); },
    throwIfCancelled: () => { if (abort.signal.aborted) throw new JobError("Cancelled"); },
    commit: () => {
      job.commits++;
      if (opts.refuseCommit || abort.signal.aborted) throw new JobError("Cancelled");
    },
  };
  return job;
}

describe("protocol", () => {
  test("a hello is checked field by field", () => {
    const request: WorkerRequest = { op: "remove-env", dir: "/x", name: ".env" };
    const ok = { as: me, drop: false, request };
    expect(parseHello(JSON.stringify(ok))).toEqual(ok);
    expect(parseHello(JSON.stringify({ ...ok, as: { ...me, uid: -1 } }))).toBeNull();
    expect(parseHello(JSON.stringify({ ...ok, request: { op: "rm-rf", dir: "/" } }))).toBeNull();
    expect(parseHello(JSON.stringify({ ...ok, request: { op: "extract", archive: "/a.zip", destDir: "/d", root: "/" } }))).toBeNull();
    expect(parseHello("not json")).toBeNull();
  });

  test("what a worker says is shape-checked and cut to length; anything else is not a message", () => {
    expect(parseWorkerMessage('{"type":"log","text":"hi"}')).toEqual({ type: "log", text: "hi" });
    expect(parseWorkerMessage(JSON.stringify({ type: "log", text: "x".repeat(10_000) }))).toMatchObject({ type: "log" });
    expect((parseWorkerMessage(JSON.stringify({ type: "log", text: "x".repeat(10_000) })) as { text: string }).text.length).toBe(4000);
    expect(parseWorkerMessage('{"type":"error","kind":"env","message":"no","status":500}')).toEqual({ type: "error", kind: "env", message: "no", status: undefined });
    expect(parseWorkerMessage('{"type":"error","kind":"root","message":"no"}')).toBeNull();
    expect(parseWorkerMessage('{"type":"result","path":7}')).toBeNull();
    expect(parseWorkerMessage("🔧 Run mode: binary")).toBeNull();
  });

  /** A stream that hands over exactly these chunks. */
  const chunks = (...parts: string[]) => new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
      controller.close();
    },
  });

  test("a finished line over the limit is refused too, not only an unfinished one", async () => {
    const seen: string[] = [];
    await expect(readLines(chunks("x".repeat(MAX_LINE_BYTES), "xxxxxxxxxx\nok\n"), line => seen.push(line))).rejects.toThrow("longer than");
    expect(seen).toEqual([]);
    // Exactly at the limit is fine.
    await readLines(chunks("x".repeat(MAX_LINE_BYTES - 1), "x\n"), line => seen.push(line));
    expect(seen.map(l => l.length)).toEqual([MAX_LINE_BYTES]);
  });

  test("the limit counts bytes: a line of three-byte characters is cut at a third as many", async () => {
    const third = Math.floor(MAX_LINE_BYTES / 3);
    await expect(readLines(chunks("€".repeat(third + 1)), () => {})).rejects.toThrow("longer than");
    const seen: string[] = [];
    // Split mid-character across chunks, and still decoded whole.
    await readLines(chunks("a€", "€b\n").pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) { for (const byte of chunk) controller.enqueue(Uint8Array.of(byte)); },
    })), line => seen.push(line));
    expect(seen).toEqual(["a€€b"]);
  });

  test("a line longer than the protocol allows ends the read", async () => {
    const huge = new Blob(["x".repeat(MAX_LINE_BYTES + 10)]).stream();
    await expect(readLines(huge, () => {})).rejects.toThrow("longer than");
    const seen: string[] = [];
    await readLines(new Blob(["a\nb\n\nc"]).stream(), line => seen.push(line));
    expect(seen).toEqual(["a", "b", "", "c"]);
  });
});

describe("identity", () => {
  test("this process is exactly itself, and nobody else", async () => {
    expect(await identityProblem(me)).toBeNull();
    expect(await identityProblem({ ...me, uid: me.uid + 1 })).toMatch(/running as uid/);
    expect(await identityProblem({ ...me, gid: me.gid + 1 })).toMatch(/running as gid/);
    // Groups beyond the ones allowed are refused; fewer would be fine.
    const extra = me.groups.filter(g => g !== me.gid);
    if (extra.length > 0) expect(await identityProblem({ ...me, groups: [] })).toMatch(/groups/);
  });

  test("an account's groups come from the account database; a uid with none gets the folder's group alone", async () => {
    const found = await lookupIdentity(me.uid, 12345);
    expect(found.uid).toBe(me.uid);
    expect(found.gid).toBe(me.gid);
    expect(found.name).not.toBeNull();
    // Every group this process holds is the account's. Not the other way round: the database
    // can list more than a session holds (macOS keeps at most 16 on a process).
    for (const group of me.groups) expect(found.groups).toContain(group);
    expect(found.groups).toContain(me.gid);

    const unknown = await lookupIdentity(4_000_000_123, 4242);
    expect(unknown).toEqual({ uid: 4_000_000_123, gid: 4242, groups: [], name: null });
  });

  test("not root, the worker runs as this user unchanged, and as no one else", () => {
    if (process.geteuid?.() === 0) return;
    expect(launchCommand(me)).toEqual({ ...workerCommand(), drop: false });
    expect(() => launchCommand({ ...me, uid: me.uid + 1 })).toThrow(JobError);
  });

  test("a worker that is not who it was meant to be does nothing", async () => {
    const extra = me.groups.filter(g => g !== me.gid);
    if (extra.length === 0) return;   // nothing to hold that it should not
    const file = join(dest, ".env");
    // Meant to hold no group but its own; it holds this user's others, so it refuses.
    await expect(runInWorker({ ...me, groups: [] }, { op: "write-env", dir: dest, name: ".env", content: "A=1\n" }))
      .rejects.toThrow(/did nothing: it is holding groups/);
    expect(existsSync(file)).toBe(false);
  });
});

describe("holding a folder", () => {
  test("on Linux the folder held is reached through /proc, whatever its name does after", async () => {
    if (process.platform !== "linux") return;
    const held = await holdFolder(dest);
    try {
      expect(held.pinned).toBe(true);
      expect(held.path).toMatch(/^\/proc\/self\/fd\/\d+$/);
      renameSync(dest, `${dest}-moved`);
      symlinkSync(root, dest);
      await Bun.write(join(held.path, "a.txt"), "x");
      expect(await Bun.file(join(`${dest}-moved`, "a.txt")).text()).toBe("x");
      expect(existsSync(join(root, "a.txt"))).toBe(false);
    } finally {
      await held.close();
    }
  });

  test("a folder of root's is worked in only where no one else can change it or a folder above", async () => {
    // As root sees it, with this user standing in for root.
    const check = async (dir: string) => (await trustedPathTo(dir, statSync(dir), me.uid)) !== null;
    // tmpdir is root's and sticky; above it, root's. Only a run with an unusual TMPDIR
    // has anything else above, and then this proves nothing either way.
    if (!(await check(root))) return;
    chmodSync(dest, 0o755);
    expect(await check(dest)).toBe(true);
    chmodSync(dest, 0o777);
    expect(await check(dest)).toBe(false);
    chmodSync(dest, 0o1777);
    expect(await check(dest)).toBe(true);
    chmodSync(dest, 0o755);
    chmodSync(root, 0o775);
    expect(await check(dest)).toBe(false);
    chmodSync(root, 0o700);
    // A name that no longer leads to the folder held.
    const held = statSync(dest);
    renameSync(dest, `${dest}-moved`);
    mkdirSync(dest);
    expect(await trustedPathTo(dest, held, me.uid)).toBeNull();
  });

  test("the path worked through is the canonical one checked, never a link someone could replace", async () => {
    const real = realpathSync(root);
    if ((await trustedPathTo(root, statSync(root), me.uid)) === null) return;   // see above
    chmodSync(dest, 0o755);
    const alias = join(root, "alias");
    symlinkSync(dest, alias);
    expect(await trustedPathTo(alias, statSync(alias), me.uid)).toBe(join(real, "dest"));
  });

  test("a folder with an ACL is not trusted, whatever its mode bits say", async () => {
    if ((await trustedPathTo(root, statSync(root), me.uid)) === null) return;   // see above
    chmodSync(dest, 0o755);
    const setfacl = Bun.which("setfacl");
    if (!setfacl || process.platform !== "linux") return;
    // A named entry with no write bit: the mode stays 0755, the ACL is there all the same.
    if (Bun.spawnSync([setfacl, "-m", "u:65534:r-x", dest]).exitCode !== 0) return;   // a filesystem without ACLs
    expect(statSync(dest).mode & 0o777).toBe(0o755);
    expect(await trustedPathTo(dest, statSync(dest), me.uid)).toBeNull();
  });
});

describe("env files through the worker", () => {
  test("a write and a removal round-trip", async () => {
    await writeEnvFileAsOwner(dest, ".env", "A=1\n");
    expect(await Bun.file(join(dest, ".env")).text()).toBe("A=1\n");
    expect(statSync(join(dest, ".env")).mode & 0o777).toBe(0o600);
    await writeEnvFileAsOwner(dest, ".env", "A=2\n");
    expect(await Bun.file(join(dest, ".env")).text()).toBe("A=2\n");
    await removeEnvFileAsOwner(dest, ".env");
    expect(readdirSync(dest)).toEqual([]);
  });

  test("a refusal comes back as the same EnvFileError, with its status", async () => {
    const outside = join(root, "outside.env");
    await Bun.write(outside, "SECRET=1\n");
    symlinkSync(outside, join(dest, "linked.env"));
    const err = await writeEnvFileAsOwner(dest, "linked.env", "PWNED=1\n").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EnvFileError);
    expect((err as EnvFileError).status).toBe(422);
    expect(await Bun.file(outside).text()).toBe("SECRET=1\n");
    // A bad name is refused before any worker starts.
    await expect(writeEnvFileAsOwner(dest, "../x.env", "X=1\n")).rejects.toMatchObject({ status: 422 });
  });

  describe("a save that fails part way", () => {
    /** A write that overwrites the start of the file with half the new content, then fails as a killed worker does. */
    const dying = (path: string) => async () => {
      await Bun.write(path, "NEW=1\nHALF");
      throw new Error("The file worker took too long and was killed");
    };

    test("puts the old content back, as a deploy's rollback does", async () => {
      const path = join(dest, ".env");
      await Bun.write(path, "OLD=1\nKEEP=2\n");
      const err = await saveEnvFileKeepingOld(dest, ".env", "NEW=1\n", { write: dying(path) }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("took too long");
      expect(await Bun.file(path).text()).toBe("OLD=1\nKEEP=2\n");
    });

    test("removes a file the save was creating", async () => {
      const path = join(dest, ".env");
      await saveEnvFileKeepingOld(dest, ".env", "NEW=1\n", { write: dying(path) }).catch(() => {});
      expect(existsSync(path)).toBe(false);
    });

    test("says so when the old content could not be put back either", async () => {
      const path = join(dest, ".env");
      await Bun.write(path, "OLD=1\n");
      const err = await saveEnvFileKeepingOld(dest, ".env", "NEW=1\n", {
        write: dying(path),
        restore: async () => { throw new Error("stalled again"); },
      }).catch((e: unknown) => e);
      expect((err as Error).message).toContain("took too long");
      expect((err as Error).message).toMatch(/partly written/i);
    });

    test("a refusal is passed on as it is, and nothing is put back over a file it never changed", async () => {
      const path = join(dest, ".env");
      await Bun.write(path, "OLD=1\n");
      let restored = 0;
      const err = await saveEnvFileKeepingOld(dest, ".env", "NEW=1\n", {
        write: async () => { throw new EnvFileError("not saved", 422); },
        restore: async () => { restored++; },
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EnvFileError);
      expect(restored).toBe(0);
    });

    test("with nothing wrong it is an ordinary save", async () => {
      await saveEnvFileKeepingOld(dest, ".env", "A=1\n");
      expect(await Bun.file(join(dest, ".env")).text()).toBe("A=1\n");
    });
  });

  test("a worker cancelled before the change starts leaves the file alone", async () => {
    const { argv, cwd } = workerCommand();
    const proc = Bun.spawn(argv, { cwd, env: { PATH: process.env.PATH ?? "" }, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    const hello = { as: me, drop: false, request: { op: "write-env", dir: dest, name: ".env", content: "A=1\n" } };
    // The cancel goes in the same write as the request, so the worker has read it before it
    // starts. The end of input alone races that: without /proc to read (macOS), the identity
    // check can finish, and the file be written, before the closed pipe is noticed.
    proc.stdin.write(`${JSON.stringify(hello)}\n${JSON.stringify({ type: "cancel" })}\n`);
    proc.stdin.end();
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    expect(out).toContain('"message":"Cancelled"');
    expect(existsSync(join(dest, ".env"))).toBe(false);
  });

  test("a worker that overruns its time is killed, and the call fails", async () => {
    await expect(runInWorker(me, { op: "write-env", dir: dest, name: ".env", content: "A=1\n" }, { timeoutMs: 1 }))
      .rejects.toThrow("took too long");
  });
});

describe("archives through the worker", () => {
  test("extract: steps and log are relayed, the commit asked of the job, the folder made", async () => {
    const archive = join(dest, "photos.zip");
    await Bun.write(archive, makeZip([{ name: "a.txt", data: "a" }, { name: "b.txt", data: "b" }]));
    const job = fakeJob();
    expect(await extractAsOwner(job, archive, dest, DEFAULT_ARCHIVE_LIMITS, "/")).toBe(join(dest, "photos"));
    expect(readdirSync(join(dest, "photos")).sort()).toEqual(["a.txt", "b.txt"]);
    expect(job.commits).toBe(1);
    expect(job.lines).toContain("step: Reading the archive's index");
    // Run as root, the folder is root's own and the work stays in this process, unannounced.
    expect(job.lines.some(l => l.startsWith("Working as "))).toBe(process.geteuid?.() !== 0);
    expect(readdirSync(dest).sort()).toEqual(["photos", "photos.zip"]);
  });

  test("compress: the zip is written and named as in-process", async () => {
    const src = join(root, "music");
    mkdirSync(src);
    await Bun.write(join(src, "song.flac"), "flac");
    const out = await compressAsOwner(fakeJob(), [src], dest, DEFAULT_ARCHIVE_LIMITS, "/");
    expect(out).toBe(join(dest, "music.zip"));
    const names = (await listZip(Bun.file(out), "music.zip", DEFAULT_ARCHIVE_LIMITS)).map(e => e.name).sort();
    expect(names).toEqual(["music/", "music/song.flac"]);
  });

  test("a hostile archive fails the job with the same message, and nothing is written", async () => {
    const archive = join(dest, "evil.zip");
    await Bun.write(archive, makeZip([{ name: "../escape.txt", data: "x" }]));
    await expect(extractAsOwner(fakeJob(), archive, dest, DEFAULT_ARCHIVE_LIMITS, "/")).rejects.toThrow("leads out of the folder");
    expect(readdirSync(dest)).toEqual(["evil.zip"]);
    expect(existsSync(join(root, "escape.txt"))).toBe(false);
  });

  test("a commit the job refuses (cancelled first) publishes nothing and leaves no workspace", async () => {
    const archive = join(dest, "photos.zip");
    await Bun.write(archive, makeZip([{ name: "a.txt", data: "a" }]));
    const job = fakeJob({ refuseCommit: true });
    await expect(extractAsOwner(job, archive, dest, DEFAULT_ARCHIVE_LIMITS, "/")).rejects.toThrow("Cancelled");
    expect(job.commits).toBe(1);
    expect(readdirSync(dest)).toEqual(["photos.zip"]);
  });

  test("a job cancelled before it starts is cancelled in the worker", async () => {
    const archive = join(dest, "photos.zip");
    await Bun.write(archive, makeZip([{ name: "a.txt", data: "a" }]));
    const job = fakeJob();
    job.abort.abort();
    await expect(extractAsOwner(job, archive, dest, DEFAULT_ARCHIVE_LIMITS, "/")).rejects.toThrow("Cancelled");
    expect(readdirSync(dest)).toEqual(["photos.zip"]);
  });

  test("a worker that does not stop when cancelled is killed after the grace period", async () => {
    workerTimings.cancelGraceMs = 1;
    const archive = join(dest, "photos.zip");
    await Bun.write(archive, makeZip([{ name: "a.txt", data: "a" }]));
    const job = fakeJob();
    // Cancelled once the worker is running, with no time for it to notice before the kill.
    const realStep = job.step;
    job.step = (s: string) => { realStep(s); job.abort.abort(); };
    await expect(extractAsOwner(job, archive, dest, DEFAULT_ARCHIVE_LIMITS, "/")).rejects.toThrow("Cancelled");
    expect(existsSync(join(dest, "photos"))).toBe(false);
  });

  test("a file the owner cannot read fails the job, saying whose rights it ran with", async () => {
    if (process.geteuid?.() === 0) return;   // root reads it regardless
    const src = join(root, "private");
    mkdirSync(src);
    await Bun.write(join(src, "secret.txt"), "x");
    chmodSync(join(src, "secret.txt"), 0o000);
    await expect(compressAsOwner(fakeJob(), [src], dest, DEFAULT_ARCHIVE_LIMITS, "/"))
      .rejects.toThrow(/permission denied.*anpan-os works in this folder as/i);
    expect(readdirSync(dest)).toEqual([]);
  });

  test("a destination that is gone fails at once", async () => {
    await expect(extractAsOwner(fakeJob(), join(dest, "a.zip"), join(root, "missing"), DEFAULT_ARCHIVE_LIMITS, "/"))
      .rejects.toThrow("no longer exists");
  });
});

/**
 * The real thing: root starting a worker as another user. Skipped unless the tests run as
 * root (they normally do not); run `sudo bun test tests/file-worker.test.ts` to include it.
 */
describe.skipIf(process.geteuid?.() !== 0)("as root, the worker is the folder's owner", () => {
  const NOBODY = 65534;

  test("files it makes are the owner's, and it cannot write where the owner cannot", async () => {
    fileWorkerPolicy.mode = "auto";
    chmodSync(root, 0o755);
    chownSync(dest, NOBODY, NOBODY);
    await writeEnvFileAsOwner(dest, ".env", "A=1\n");
    expect(lstatSync(join(dest, ".env")).uid).toBe(NOBODY);

    const archive = join(dest, "photos.zip");
    await Bun.write(archive, makeZip([{ name: "a.txt", data: "a" }]));
    chownSync(archive, NOBODY, NOBODY);
    const out = await extractAsOwner(fakeJob(), archive, dest, DEFAULT_ARCHIVE_LIMITS, "/");
    expect(lstatSync(join(out, "a.txt")).uid).toBe(NOBODY);

    // A folder of root's, where nobody may not write: the kernel refuses the worker.
    const rootOnly = join(root, "root-only");
    mkdirSync(rootOnly, { mode: 0o755 });
    const who: Identity = await lookupIdentity(NOBODY, NOBODY);
    await expect(runInWorker(who, { op: "write-env", dir: rootOnly, name: ".env", content: "A=1\n" }))
      .rejects.toThrow(/permission denied/);
    expect(existsSync(join(rootOnly, ".env"))).toBe(false);
  });
});
