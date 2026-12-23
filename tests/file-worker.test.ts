import { test, expect, describe, beforeEach, afterEach, spyOn } from "bun:test";
import { chmodSync, chownSync, closeSync, existsSync, openSync, writeSync, realpathSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DEFAULT_ARCHIVE_LIMITS, listZip } from "../src/lib/archives";
import { EnvFileError, envBackupName, envContentDigest } from "../src/lib/env-files";
import { JobError } from "../src/lib/jobs";
import { currentIdentity, identityProblem, lookupIdentity } from "../src/lib/file-worker/identity";
import { WorkerRefusalError, WorkerUnavailableError, fileWorkerPolicy, launchCommand, runInWorker, workerCommand, workerTimings } from "../src/lib/file-worker/client";
import {
  compressAsOwner, discardEnvBackupAsOwner, envWorker, extractAsOwner, holdFolder, readEnvFileAsOwner, rollbackEnvFileAsOwner,
  settleEnvFiles, trustedPathTo, writeEnvFileAsOwner, writeWasUndone, type ArchiveJob,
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
 *
 * Run as root (`sudo bun test tests/file-worker.test.ts`), a fixture folder is root's own,
 * and root's own folders are worked in by the server itself, never by a worker: so there is no
 * worker to stand in for or watch. The tests that do (the `envWorker.run` stand-ins, the
 * concurrency and post-commit ones, the spawn failure) are skipped there; the ownership switch
 * has its own tests at the end, which are the other way round.
 */
const asRoot = process.geteuid?.() === 0;
/** A test of the worker itself: skipped as root, where no worker is used for a folder of root's. */
const workerTest = asRoot ? test.skip : test;

let root: string;
let dest: string;
const me = currentIdentity();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "anpan-worker-"));
  dest = join(root, "dest");
  mkdirSync(dest);
  fileWorkerPolicy.mode = "always";
});
const realTimings = { ...workerTimings };
const realRun = envWorker.run;
afterEach(() => {
  fileWorkerPolicy.mode = "auto";
  Object.assign(workerTimings, realTimings);
  envWorker.run = realRun;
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
    const request: WorkerRequest = { op: "recover-env", dir: "/x", name: ".env", discard: false, force: false };
    const ok = { as: me, drop: false, request };
    expect(parseHello(JSON.stringify(ok))).toEqual(ok);
    expect(parseHello(JSON.stringify({ ...ok, as: { ...me, uid: -1 } }))).toBeNull();
    expect(parseHello(JSON.stringify({ ...ok, request: { op: "rm-rf", dir: "/" } }))).toBeNull();
    expect(parseHello(JSON.stringify({ ...ok, request: { op: "recover-env", dir: "/x", name: ".env" } }))).toBeNull();
    expect(parseHello(JSON.stringify({ ...ok, request: { op: "recover-env", dir: "/x", name: ".env", discard: false } }))).toBeNull();
    expect(parseHello(JSON.stringify({ ...ok, request: { op: "recover-env", dir: "/x", name: ".env", discard: false, force: "yes" } }))).toBeNull();
    expect(parseHello(JSON.stringify({ ...ok, request: { op: "write-env", dir: "/x", name: ".env" } }))).toBeNull();
    expect(parseHello(JSON.stringify({ ...ok, request: { op: "extract", archive: "/a.zip", destDir: "/d", root: "/" } }))).toBeNull();
    expect(parseHello("not json")).toBeNull();
  });

  test("an env file request names its folder by an absolute path, and binds a forced recovery by a digest", () => {
    const hello = (request: Record<string, unknown>) => parseHello(JSON.stringify({ as: me, drop: false, request }));
    // A worker starts in "/": a relative folder would name another place there.
    for (const dir of ["stacks/app", "./app", ""]) {
      expect(hello({ op: "write-env", dir, name: ".env", content: "A=1\n" })).toBeNull();
      expect(hello({ op: "read-env", dir, name: ".env", maxBytes: 10 })).toBeNull();
      expect(hello({ op: "recover-env", dir, name: ".env", discard: false, force: false })).toBeNull();
    }
    const next = envContentDigest("A=1\n");
    expect(hello({ op: "recover-env", dir: "/x", name: ".env", discard: false, force: true, next })).not.toBeNull();
    for (const bad of ["abc", next.toUpperCase(), 7]) {
      expect(hello({ op: "recover-env", dir: "/x", name: ".env", discard: false, force: true, next: bad })).toBeNull();
    }
  });

  test("a limit is any finite number from zero up (a size set in gigabytes is not whole bytes); an id is a whole number", () => {
    const limits = (maxBytes: number) => ({ maxEntries: 100, maxBytes, maxTarFileBytes: 1024 });
    const hello = (l: object, as: object = me) => JSON.stringify({
      as, drop: false, request: { op: "extract", archive: "/a.zip", destDir: "/d", limits: l, root: "/" },
    });
    // extract_max_gb = 0.1
    expect(parseHello(hello(limits(0.1 * 1024 ** 3)))).not.toBeNull();
    expect(parseHello(hello(limits(0)))).not.toBeNull();
    for (const bad of [-1, Number.NaN, "1"]) expect(parseHello(hello(limits(bad as number)))).toBeNull();
    expect(parseHello(hello({ maxEntries: 1, maxBytes: 1 }))).toBeNull();
    // uid and gid stay whole numbers.
    expect(parseHello(hello(limits(1), { ...me, uid: 1.5 }))).toBeNull();
    expect(parseHello(hello(limits(1), { ...me, gid: 0.5 }))).toBeNull();
  });

  test("what a worker says is shape-checked and cut to length; anything else is not a message", () => {
    expect(parseWorkerMessage('{"type":"log","text":"hi"}')).toEqual({ type: "log", text: "hi" });
    expect(parseWorkerMessage(JSON.stringify({ type: "log", text: "x".repeat(10_000) }))).toMatchObject({ type: "log" });
    expect((parseWorkerMessage(JSON.stringify({ type: "log", text: "x".repeat(10_000) })) as { text: string }).text.length).toBe(4000);
    expect(parseWorkerMessage('{"type":"error","kind":"env","message":"no","status":500}')).toEqual({ type: "error", kind: "env", message: "no", status: undefined });
    expect(parseWorkerMessage('{"type":"error","kind":"root","message":"no"}')).toBeNull();
    expect(parseWorkerMessage('{"type":"result","path":7}')).toBeNull();
    expect(parseWorkerMessage('{"type":"result","path":null,"recovery":"restored"}')).toMatchObject({ type: "result", recovery: "restored" });
    expect(parseWorkerMessage('{"type":"result","path":null,"recovery":"deleted-everything"}')).toBeNull();
    expect(parseWorkerMessage('{"type":"result","path":null,"content":7}')).toBeNull();
    expect(parseWorkerMessage('{"type":"error","kind":"refused","message":"no"}')).toMatchObject({ kind: "refused" });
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
  test("a write creates, then rewrites in place, and leaves no backup behind", async () => {
    await writeEnvFileAsOwner(dest, ".env", "A=1\n");
    expect(await Bun.file(join(dest, ".env")).text()).toBe("A=1\n");
    expect(statSync(join(dest, ".env")).mode & 0o777).toBe(0o600);
    const ino = statSync(join(dest, ".env")).ino;
    await writeEnvFileAsOwner(dest, ".env", "A=2\n");
    expect(await Bun.file(join(dest, ".env")).text()).toBe("A=2\n");
    expect(statSync(join(dest, ".env")).ino).toBe(ino);
    expect(readdirSync(dest)).toEqual([".env"]);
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
    const backup = () => join(dest, envBackupName(".env"));
    /** Every request sent to a worker, as sent. */
    let sent: WorkerRequest[] = [];
    beforeEach(() => { sent = []; });

    /**
     * Workers that leave what a worker killed mid-write leaves: the write runs for real (and
     * so keeps its sidecar, as every write does), then the start of the file is overwritten
     * with half the new content, and the call fails as a kill does. Everything else (the
     * recovery) goes to a real worker.
     */
    function killedMidWrite(): void {
      envWorker.run = async (who, request, host) => {
        sent.push(request);
        if (request.op !== "write-env") return realRun(who, request, host);
        const path = join(request.dir, request.name);
        const old = await Bun.file(path).exists() ? await Bun.file(path).text() : "";
        await realRun(who, request, host);
        // What a write stopped three bytes in leaves: the start of the new over the rest of the old.
        await Bun.write(path, request.content.slice(0, 3) + old.slice(3));
        throw new JobError("The file worker took too long and was killed");
      };
    }

    workerTest("is put back from the sidecar beside it, by force, and the sidecar removed", async () => {
      const path = join(dest, ".env");
      await Bun.write(path, "OLD=1\nKEEP=2\nAND=a longer tail\n");
      killedMidWrite();
      const err = await writeEnvFileAsOwner(dest, ".env", "NEW=1\n").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(JobError);
      expect((err as Error).message).toContain("took too long");
      expect(await Bun.file(path).text()).toBe("OLD=1\nKEEP=2\nAND=a longer tail\n");
      expect(readdirSync(dest)).toEqual([".env"]);
      expect(sent).toEqual([
        { op: "write-env", dir: dest, name: ".env", content: "NEW=1\n" },
        // Bound to this write: the digest of what it was writing.
        { op: "recover-env", dir: dest, name: ".env", discard: false, force: true, next: envContentDigest("NEW=1\n") },
      ]);
    });

    workerTest("a worker that wrote it all and died before answering is undone too: its sidecar is still there", async () => {
      const path = join(dest, ".env");
      await Bun.write(path, "OLD=1\n");
      envWorker.run = async (who, request, host) => {
        sent.push(request);
        if (request.op !== "write-env") return realRun(who, request, host);
        await realRun(who, request, host);
        throw new JobError("The file worker stopped without an answer (exit code 1)");
      };
      await expect(writeEnvFileAsOwner(dest, ".env", "NEW=1\n")).rejects.toThrow("without an answer");
      // Without the sidecar kept through the worker's end, this would be left as NEW=1.
      expect(await Bun.file(path).text()).toBe("OLD=1\n");
      expect(readdirSync(dest)).toEqual([".env"]);
    });

    workerTest("the sidecar is there when the parent reads the file back, and gone only once that has verified", async () => {
      const path = join(dest, ".env");
      await Bun.write(path, "OLD=1\n");
      const seen: string[] = [];
      envWorker.run = async (who, request, host) => {
        sent.push(request);
        const result = await realRun(who, request, host);
        seen.push(`${request.op}${request.op === "recover-env" && request.discard ? " discard" : ""}: ${existsSync(backup()) ? "sidecar" : "no sidecar"}`);
        return result;
      };
      await writeEnvFileAsOwner(dest, ".env", "NEW=1\n");
      expect(seen).toEqual(["write-env: sidecar", "recover-env discard: no sidecar"]);
      expect(sent[1]).toEqual({ op: "recover-env", dir: dest, name: ".env", discard: true, force: false });
      expect(await Bun.file(path).text()).toBe("NEW=1\n");
    });

    workerTest("a read-back that disagrees is undone from the sidecar, whatever the worker said", async () => {
      const path = join(dest, ".env");
      await Bun.write(path, "OLD=1\nKEEP=2\n");
      // A worker its user tampered with: it writes, answers "done", and leaves other bytes.
      envWorker.run = async (who, request, host) => {
        sent.push(request);
        const result = await realRun(who, request, host);
        if (request.op === "write-env") await Bun.write(path, "NEW=2\n");
        return result;
      };
      await expect(writeEnvFileAsOwner(dest, ".env", "NEW=1\n")).rejects.toThrow(/did not hold what was written/);
      expect(await Bun.file(path).text()).toBe("OLD=1\nKEEP=2\n");
      expect(readdirSync(dest)).toEqual([".env"]);
      expect(sent.at(-1)).toMatchObject({ op: "recover-env", force: true });
    });

    workerTest("a verified save whose sidecar can be neither marked done nor removed is not acknowledged: it is put back", async () => {
      const path = join(dest, ".env");
      await Bun.write(path, "OLD=1\n");
      // The worker asked to be done with the sidecar dies before it does anything.
      envWorker.run = async (who, request, host) => {
        sent.push(request);
        if (request.op === "recover-env" && request.discard) throw new JobError("The file worker stopped without an answer");
        return realRun(who, request, host);
      };
      await expect(writeEnvFileAsOwner(dest, ".env", "NEW=1\n")).rejects.toThrow(/could neither be marked as done nor removed/);
      // Left as it was, the sidecar would still describe the write, and a later settle or forced
      // recovery could put OLD back over whatever came after: so the save does not stand.
      expect(await Bun.file(path).text()).toBe("OLD=1\n");
      expect(readdirSync(dest)).toEqual([".env"]);
      expect(sent.at(-1)).toEqual({ op: "recover-env", dir: dest, name: ".env", discard: false, force: true, next: envContentDigest("NEW=1\n") });
    });

    workerTest("one whose worker marked its sidecar done, then died, stands: nothing is left to put back", async () => {
      const path = join(dest, ".env");
      await Bun.write(path, "OLD=1\n");
      envWorker.run = async (who, request, host) => {
        if (request.op === "recover-env" && request.discard) {
          // What a worker that marked the sidecar done and died before removing it leaves.
          const handle = openSync(backup(), "r+");
          writeSync(handle, "-", "anpan-env-backup/2 ".length, "latin1");
          closeSync(handle);
          throw new JobError("The file worker stopped without an answer");
        }
        return realRun(who, request, host);
      };
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        await writeEnvFileAsOwner(dest, ".env", "NEW=1\n");
      } finally {
        warn.mockRestore();
      }
      expect(await Bun.file(path).text()).toBe("NEW=1\n");
      expect(readdirSync(dest)).toEqual([".env"]);
    });

    workerTest("a failed save never undoes an earlier acknowledged one whose sidecar was left behind", async () => {
      const path = join(dest, ".env");
      await Bun.write(path, "OLD=1\n");
      // A save that was acknowledged and whose sidecar stayed: a deploy's that could not be
      // dropped (kept here, so not marked done either), the hardest case.
      await writeEnvFileAsOwner(dest, ".env", "FIRST=1\n", { keepBackup: true });
      expect(existsSync(backup())).toBe(true);
      // The next save's worker dies before it settles that sidecar: it wrote nothing.
      envWorker.run = async (who, request, host) => {
        sent.push(request);
        if (request.op === "write-env") throw new JobError("The file worker stopped without an answer (exit code 1)");
        return realRun(who, request, host);
      };
      await expect(writeEnvFileAsOwner(dest, ".env", "SECOND=1\n")).rejects.toThrow("without an answer");
      // The forced recovery was for SECOND's write; the sidecar is FIRST's, so it was settled
      // by the file's state (FIRST finished), not put back.
      expect(await Bun.file(path).text()).toBe("FIRST=1\n");
      expect(readdirSync(dest)).toEqual([".env"]);
      // A done-marked one is the same, even when it records this very content: never put back.
      envWorker.run = realRun;
      await writeEnvFileAsOwner(dest, ".env", "THIRD=1\n", { keepBackup: true });
      const handle = openSync(backup(), "r+");
      writeSync(handle, "-", "anpan-env-backup/2 ".length, "latin1");
      closeSync(handle);
      envWorker.run = async (who, request, host) => {
        if (request.op === "write-env") throw new JobError("The file worker stopped without an answer (exit code 1)");
        return realRun(who, request, host);
      };
      await expect(writeEnvFileAsOwner(dest, ".env", "THIRD=1\n")).rejects.toThrow("without an answer");
      expect(await Bun.file(path).text()).toBe("THIRD=1\n");
      expect(readdirSync(dest)).toEqual([".env"]);
    });

    workerTest("a worker that cannot be started wrote nothing: no recovery is tried, and the error says so", async () => {
      const path = join(dest, ".env");
      await Bun.write(path, "OLD=1\n");
      envWorker.run = async (_who, request) => {
        sent.push(request);
        throw new WorkerUnavailableError("This folder belongs to another user, and anpan-os works in it as that user, which needs setpriv");
      };
      const err = await writeEnvFileAsOwner(dest, ".env", "NEW=1\n").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WorkerUnavailableError);
      expect((err as Error).message).not.toMatch(/partly written/);
      expect(sent.map(r => r.op)).toEqual(["write-env"]);
      expect(await Bun.file(path).text()).toBe("OLD=1\n");
    });

    workerTest("a spawn that throws at once (out of descriptors) is the same: no worker ran, so nothing is put back", async () => {
      const path = join(dest, ".env");
      await Bun.write(path, "OLD=1\n");
      const spawn = spyOn(Bun, "spawn").mockImplementation((() => {
        throw Object.assign(new Error("EMFILE: too many open files, uv_spawn"), { code: "EMFILE" });
      }) as unknown as typeof Bun.spawn);
      try {
        const err = await writeEnvFileAsOwner(dest, ".env", "NEW=1\n").catch((e: unknown) => e);
        expect(err).toBeInstanceOf(WorkerUnavailableError);
        expect((err as Error).message).toContain("EMFILE");
        // One attempt, and no second one to recover what was never written.
        expect(spawn).toHaveBeenCalledTimes(1);
      } finally {
        spawn.mockRestore();
      }
      expect(await Bun.file(path).text()).toBe("OLD=1\n");
      expect(readdirSync(dest)).toEqual([".env"]);
      // A process that started and then failed is not "unavailable": it may have written.
      const failed = await runInWorker(me, { op: "write-env", dir: dest, name: "../x.env", content: "A=1\n" }).catch((e: unknown) => e);
      expect(failed).toBeInstanceOf(EnvFileError);
      expect(failed).not.toBeInstanceOf(WorkerUnavailableError);
    });

    workerTest("removes a file it was creating", async () => {
      killedMidWrite();
      await expect(writeEnvFileAsOwner(dest, ".env", "NEW=1\n")).rejects.toThrow("took too long");
      expect(readdirSync(dest)).toEqual([]);
    });

    workerTest("no old content ever goes to a worker: the sidecar stays in the folder, made and read by the owner", async () => {
      const path = join(dest, ".env");
      await Bun.write(path, "SECRET=only-the-owner-reads-this\n");
      // Only the owner may read it. Run as root, the server could read it all the same; what
      // matters is that nothing it read is sent (see the root-only test below).
      chmodSync(path, 0o600);
      killedMidWrite();
      await expect(writeEnvFileAsOwner(dest, ".env", "NEW=1\n")).rejects.toThrow("took too long");
      expect(await Bun.file(path).text()).toBe("SECRET=only-the-owner-reads-this\n");
      const recover = sent.find(r => r.op === "recover-env");
      expect(recover).toEqual({ op: "recover-env", dir: dest, name: ".env", discard: false, force: true, next: envContentDigest("NEW=1\n") });
      expect(JSON.stringify(sent)).not.toContain("only-the-owner");
    });

    workerTest("says so when the file could not be put back either, and the next save puts it back first", async () => {
      const path = join(dest, ".env");
      await Bun.write(path, "OLD=1\nKEEP=2\n");
      killedMidWrite();
      const real = envWorker.run;
      envWorker.run = async (who, request, host) => {
        if (request.op === "recover-env") throw new JobError("stalled again");
        return real(who, request, host);
      };
      const err = await writeEnvFileAsOwner(dest, ".env", "NEW=1\n").catch((e: unknown) => e);
      expect((err as Error).message).toContain("took too long");
      expect((err as Error).message).toMatch(/partly written.*stalled again.*put back from \.\.env\.anpan-backup/);
      expect(existsSync(backup())).toBe(true);

      // The next save finds the sidecar, sees what an interrupted write left, puts the old
      // content back, and only then writes. Kept, its own sidecar shows what it started from:
      // the old content, not the half-written one.
      envWorker.run = realRun;
      await writeEnvFileAsOwner(dest, ".env", "NEXT=1\n", { keepBackup: true });
      expect(await Bun.file(path).text()).toBe("NEXT=1\n");
      await rollbackEnvFileAsOwner(dest, ".env");
      expect(await Bun.file(path).text()).toBe("OLD=1\nKEEP=2\n");
      expect(readdirSync(dest)).toEqual([".env"]);
    });

    workerTest("a refusal is passed on as it is, and nothing is put back over a file it never changed", async () => {
      const path = join(dest, ".env");
      await Bun.write(path, "OLD=1\n");
      envWorker.run = async (_who, request) => {
        sent.push(request);
        throw new EnvFileError("not saved", 422);
      };
      const err = await writeEnvFileAsOwner(dest, ".env", "NEW=1\n").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EnvFileError);
      expect(sent).toHaveLength(1);
    });
  });

  workerTest("a worker that says it wrote what it did not fails the save, checked by reading the file back", async () => {
    const path = join(dest, ".env");
    await Bun.write(path, "OLD=1\n");
    // A worker its user tampered with: it answers "done" and writes nothing.
    envWorker.run = async (who, request, host) => request.op === "write-env" ? null : realRun(who, request, host);
    await expect(writeEnvFileAsOwner(dest, ".env", "NEW=1\n")).rejects.toThrow(/did not hold what was written/);
    expect(await Bun.file(path).text()).toBe("OLD=1\n");
    // Nor is a file that is not there taken as written.
    await expect(writeEnvFileAsOwner(dest, "fresh.env", "NEW=1\n")).rejects.toThrow(/did not hold what was written/);
  });

  test("a deploy's sidecars: kept after the write, put back by a rollback, or dropped once it succeeds", async () => {
    const path = join(dest, "app.env");
    await Bun.write(path, "OLD=1\n");
    await writeEnvFileAsOwner(dest, "app.env", "NEW=1\n", { keepBackup: true });
    await writeEnvFileAsOwner(dest, "made.env", "NEW=1\n", { keepBackup: true });
    expect(readdirSync(dest).sort()).toEqual([envBackupName("app.env"), envBackupName("made.env"), "app.env", "made.env"].sort());
    // Rolled back: the old content in place, the file it made gone, no sidecar left.
    await rollbackEnvFileAsOwner(dest, "app.env");
    await rollbackEnvFileAsOwner(dest, "made.env");
    expect(await Bun.file(path).text()).toBe("OLD=1\n");
    expect(readdirSync(dest)).toEqual(["app.env"]);
    // Succeeded: the new content stays, and so does nothing else.
    await writeEnvFileAsOwner(dest, "app.env", "NEW=2\n", { keepBackup: true });
    await discardEnvBackupAsOwner(dest, "app.env");
    expect(await Bun.file(path).text()).toBe("NEW=2\n");
    expect(readdirSync(dest)).toEqual(["app.env"]);
    // The sidecar is gone now, so a rollback has nothing to put back from, and says so.
    await expect(rollbackEnvFileAsOwner(dest, "app.env")).rejects.toThrow(/is gone/);
    expect(await Bun.file(path).text()).toBe("NEW=2\n");
  });

  test("a rollback fails, not reports success, when the folder's owner removed the sidecar: the deploy's values are still in the file", async () => {
    const path = join(dest, "app.env");
    await Bun.write(path, "OLD=1\n");
    await writeEnvFileAsOwner(dest, "app.env", "REJECTED=1\n", { keepBackup: true });
    rmSync(join(dest, envBackupName("app.env")));
    const err = await rollbackEnvFileAsOwner(dest, "app.env").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EnvFileError);
    expect((err as Error).message).toContain(`${envBackupName("app.env")}`);
    expect((err as Error).message).toMatch(/still holds what the deploy wrote/);
    expect(await Bun.file(path).text()).toBe("REJECTED=1\n");
  });

  test("a rollback whose sidecar cannot be read as one puts nothing back, and says so", async () => {
    const path = join(dest, "app.env");
    await Bun.write(path, "OLD=1\n");
    await writeEnvFileAsOwner(dest, "app.env", "NEW=1\n", { keepBackup: true });
    // Damaged since: cut short, so no reader takes it for a sidecar, and it is only dropped.
    await Bun.write(join(dest, envBackupName("app.env")), "anpan-env-backup/2 present 6");
    const err = await rollbackEnvFileAsOwner(dest, "app.env").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EnvFileError);
    expect((err as Error).message).toMatch(/could not be read as one.*still holds what the deploy wrote/);
    expect(await Bun.file(path).text()).toBe("NEW=1\n");
  });

  workerTest("a failed save whose sidecar was only dropped, not put back, is not taken for undone", async () => {
    const path = join(dest, ".env");
    await Bun.write(path, "OLD=1\n");
    envWorker.run = async (who, request, host) => {
      if (request.op !== "write-env") return realRun(who, request, host);
      await realRun(who, request, host);
      // The sidecar damaged, and the worker gone: the file holds the new content.
      await Bun.write(join(dest, envBackupName(".env")), "anpan-env-backup/2 present");
      throw new JobError("The file worker stopped without an answer (exit code 1)");
    };
    const err = await writeEnvFileAsOwner(dest, ".env", "NEW=1\n").catch((e: unknown) => e);
    expect((err as Error).message).toContain("without an answer");
    expect(await Bun.file(path).text()).toBe("NEW=1\n");
    // So a deploy keeps it among the files it wrote, and its rollback says it could not be put back.
    expect(writeWasUndone(err)).toBe(false);
  });

  workerTest("a worker that does not say what the rollback did is not taken to have put the file back", async () => {
    const path = join(dest, "app.env");
    await Bun.write(path, "OLD=1\n");
    await writeEnvFileAsOwner(dest, "app.env", "NEW=1\n", { keepBackup: true });
    envWorker.run = async (who, request, host) => request.op === "recover-env" ? null : realRun(who, request, host);
    await expect(rollbackEnvFileAsOwner(dest, "app.env")).rejects.toThrow(/did not say/);
    expect(await Bun.file(path).text()).toBe("NEW=1\n");
  });

  test("a rollback undoes a deploy's write even if the file was changed after it", async () => {
    const path = join(dest, "app.env");
    await Bun.write(path, "OLD=1\n");
    await writeEnvFileAsOwner(dest, "app.env", "NEW=1\n", { keepBackup: true });
    await Bun.write(path, "SOMETHING=else\n");
    await rollbackEnvFileAsOwner(dest, "app.env");
    expect(await Bun.file(path).text()).toBe("OLD=1\n");
  });

  describe("settling the env files of a folder before they are used", () => {
    test("an interrupted save is put back, a finished one only loses its sidecar, a hand edit is kept", async () => {
      const old = "OLD=1\nKEEP=2\nAND=a longer tail\n";
      await Bun.write(join(dest, ".env"), old);
      await Bun.write(join(dest, "done.env"), "OLD=1\n");
      await Bun.write(join(dest, "hand.env"), "OLD=1\n");
      for (const name of [".env", "done.env", "hand.env"]) {
        await writeEnvFileAsOwner(dest, name, "NEW=1\nHALF=written\n", { keepBackup: true });
      }
      await Bun.write(join(dest, ".env"), `NEW=1\nHA${old.slice(8)}`);   // stopped part way
      await Bun.write(join(dest, "hand.env"), "HAND=edited\n");
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        await settleEnvFiles(dest);
      } finally {
        warn.mockRestore();
      }
      expect(await Bun.file(join(dest, ".env")).text()).toBe(old);
      expect(await Bun.file(join(dest, "done.env")).text()).toBe("NEW=1\nHALF=written\n");
      expect(await Bun.file(join(dest, "hand.env")).text()).toBe("HAND=edited\n");
      expect(readdirSync(dest).sort()).toEqual([".env", "done.env", "hand.env"]);
    });

    test("a file a save was creating, and that is half written, is removed", async () => {
      await writeEnvFileAsOwner(dest, "made.env", "NEW=1\nTWO=2\n", { keepBackup: true });
      await Bun.write(join(dest, "made.env"), "NEW=");
      await settleEnvFiles(dest);
      expect(readdirSync(dest)).toEqual([]);
    });

    test("nothing to settle is nothing done; a folder that is not there is too", async () => {
      await Bun.write(join(dest, ".env"), "A=1\n");
      const run = spyOn(envWorker, "run");
      try {
        await settleEnvFiles(dest);
        await settleEnvFiles(join(root, "nowhere"));
        expect(run).not.toHaveBeenCalled();
      } finally {
        run.mockRestore();
      }
    });

    test("only the names asked for are settled: a sidecar beside one the stack never uses cannot stop the rest", async () => {
      const old = "OLD=1\nKEEP=2\nAND=a longer tail\n";
      await Bun.write(join(dest, ".env"), old);
      await writeEnvFileAsOwner(dest, ".env", "NEW=1\nHALF=written\n", { keepBackup: true });
      await Bun.write(join(dest, ".env"), `NEW=1\nHA${old.slice(8)}`);   // stopped part way
      // A sidecar that is not one anpan-os made, beside a name the stack does not use.
      symlinkSync(join(dest, ".env"), join(dest, envBackupName("unrelated.env")));
      await settleEnvFiles(dest, new Set([".env", "other.env"]));
      expect(await Bun.file(join(dest, ".env")).text()).toBe(old);
      expect(lstatSync(join(dest, envBackupName("unrelated.env"))).isSymbolicLink()).toBe(true);
      // Without the names, every one that shows is settled, and that one is refused.
      await expect(settleEnvFiles(dest)).rejects.toThrow(/not a backup anpan-os made/);
    });

    test("a sidecar anpan-os did not make is refused, and the file is left alone", async () => {
      await Bun.write(join(dest, ".env"), "A=1\n");
      symlinkSync(join(dest, ".env"), join(dest, envBackupName(".env")));
      await expect(settleEnvFiles(dest)).rejects.toThrow(/not a backup anpan-os made/);
      expect(await Bun.file(join(dest, ".env")).text()).toBe("A=1\n");
    });

    workerTest("is done under the file's lock: it waits for a save in progress", async () => {
      await Bun.write(join(dest, ".env"), "OLD=1\n");
      let entered!: () => void;
      const holding = new Promise<void>(r => { entered = r; });
      let go!: () => void;
      const gate = new Promise<void>(r => { go = r; });
      const order: string[] = [];
      envWorker.run = async (who, request, host) => {
        const result = await realRun(who, request, host);
        // Held after the write, its sidecar there, as a save is between its write and its check.
        if (request.op === "write-env") {
          entered();
          await gate;
        }
        order.push(request.op);
        return result;
      };
      // The save's sidecar is the thing settle would otherwise judge while it is under way.
      const save = writeEnvFileAsOwner(dest, ".env", "NEW=1\n", { keepBackup: true });
      await holding;
      const settled = settleEnvFiles(dest).then(() => order.push("settled"));
      await Bun.sleep(30);
      expect(order).toEqual([]);
      go();
      await Promise.all([save, settled]);
      // Settled after the save, which it found finished and left alone.
      expect(order).toEqual(["write-env", "recover-env", "settled"]);
      expect(await Bun.file(join(dest, ".env")).text()).toBe("NEW=1\n");
      expect(readdirSync(dest)).toEqual([".env"]);
    });
  });

  workerTest("two saves of one file: a failed one never undoes the one that succeeded", async () => {
    const path = join(dest, ".env");
    // The failing save is killed mid-write; the other is an ordinary save. Whichever holds
    // the file first, the other waiting behind it, the file ends as the save that succeeded,
    // never as it was before both.
    for (const first of ["ok", "fail"] as const) {
      await Bun.write(path, "OLD=1\n");
      let entered!: () => void;
      const holding = new Promise<void>(r => { entered = r; });
      let go!: () => void;
      const gate = new Promise<void>(r => { go = r; });
      let gated = false;
      envWorker.run = async (who, request, host) => {
        if (request.op === "write-env" && !gated) {
          gated = true;
          entered();
          await gate;
        }
        if (request.op !== "write-env" || request.content !== "FAIL=1\n") return realRun(who, request, host);
        await realRun(who, request, host);
        await Bun.write(path, "FAIL=1\nHALF");
        throw new JobError("The file worker took too long and was killed");
      };
      const save = (which: "ok" | "fail") =>
        writeEnvFileAsOwner(dest, ".env", which === "ok" ? "OK=1\n" : "FAIL=1\n").then(() => which, () => `${which} failed`);
      const a = save(first);
      await holding;
      const b = save(first === "ok" ? "fail" : "ok");
      await Bun.sleep(30);
      go();
      expect((await Promise.all([a, b])).sort()).toEqual(["fail failed", "ok"]);
      expect(await Bun.file(path).text()).toBe("OK=1\n");
      expect(readdirSync(dest)).toEqual([".env"]);
    }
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

describe("reading an env file as its folder's owner", () => {
  test("gives its text, or null when there is none", async () => {
    expect(await readEnvFileAsOwner(dest, ".env", 1024)).toBeNull();
    await Bun.write(join(dest, ".env"), "A=1\nB=ü\n");
    expect(await readEnvFileAsOwner(dest, ".env", 1024)).toBe("A=1\nB=ü\n");
  });

  test("refuses a link, a name that is not an env file's, and more than was asked for", async () => {
    const outside = join(root, "outside.env");
    await Bun.write(outside, "SECRET=1\n");
    symlinkSync(outside, join(dest, ".env"));
    const err = await readEnvFileAsOwner(dest, ".env", 1024).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EnvFileError);
    expect((err as Error).message).toContain("is a link");
    await expect(readEnvFileAsOwner(dest, "../x.env", 1024)).rejects.toBeInstanceOf(EnvFileError);
    await Bun.write(join(dest, "big.env"), "A=".padEnd(2000, "x"));
    await expect(readEnvFileAsOwner(dest, "big.env", 1000)).rejects.toThrow(/larger than/);
  });

  workerTest("goes to the owner's worker as a request that carries no content, and is checked on the way back", async () => {
    await Bun.write(join(dest, ".env"), "A=1\n");
    const sent: WorkerRequest[] = [];
    envWorker.run = async (who, request, host) => { sent.push(request); return realRun(who, request, host); };
    await readEnvFileAsOwner(dest, ".env", 1024);
    expect(sent).toEqual([{ op: "read-env", dir: dest, name: ".env", maxBytes: 1024 }]);
    // A worker its user tampered with, sending more than it was asked for.
    envWorker.run = async () => ({ path: null, recovery: null, content: "x".repeat(2000) });
    await expect(readEnvFileAsOwner(dest, ".env", 1024)).rejects.toThrow(/more of \.env than was asked/);
    // Counted in bytes, not characters: 1024 of these are 3072 bytes.
    envWorker.run = async () => ({ path: null, recovery: null, content: "€".repeat(1024) });
    await expect(readEnvFileAsOwner(dest, ".env", 1024)).rejects.toThrow(/more of \.env than was asked/);
  });

  workerTest("a stack folder given as a relative path reaches the worker as the absolute one this process holds", async () => {
    await Bun.write(join(dest, ".env"), "A=1\n");
    const sent: WorkerRequest[] = [];
    envWorker.run = async (who, request, host) => { sent.push(request); return realRun(who, request, host); };
    const rel = relative(process.cwd(), dest);
    expect(rel.startsWith("/")).toBe(false);
    expect(await readEnvFileAsOwner(rel, ".env", 1024)).toBe("A=1\n");
    await writeEnvFileAsOwner(rel, ".env", "A=2\n");
    expect(await Bun.file(join(dest, ".env")).text()).toBe("A=2\n");
    expect(sent.map(r => r.op)).toEqual(["read-env", "write-env", "recover-env"]);
    for (const request of sent) expect((request as { dir: string }).dir).toBe(dest);
  });
});

describe("a worker that is not given what it needs, or leaves something behind", () => {
  test("an extraction limit set in gigabytes, so not a whole number of bytes, reaches the worker", async () => {
    const archive = join(dest, "photos.zip");
    await Bun.write(archive, makeZip([{ name: "a.txt", data: "a" }]));
    // extract_max_gb = 0.1
    const limits = { ...DEFAULT_ARCHIVE_LIMITS, maxBytes: 0.1 * 1024 ** 3 };
    expect(Number.isInteger(limits.maxBytes)).toBe(false);
    expect(await extractAsOwner(fakeJob(), archive, dest, limits, "/")).toBe(join(dest, "photos"));
    expect(await Bun.file(join(dest, "photos", "a.txt")).text()).toBe("a");
  });

  workerTest("a worker that did nothing says so as a refusal, which is no reason to put anything back", async () => {
    // Not the group it was meant to hold: the identity check refuses before any operation runs.
    const err = await runInWorker({ ...me, gid: me.gid + 12345 }, { op: "write-env", dir: dest, name: ".env", content: "A=1\n" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkerRefusalError);
    expect((err as Error).message).toMatch(/did nothing/);
    expect(existsSync(join(dest, ".env"))).toBe(false);
  });

  workerTest("a save a worker refused is not undone by putting back what an earlier, standing save kept", async () => {
    const path = join(dest, ".env");
    await Bun.write(path, "OLD=1\n");
    // An earlier save (a deploy's) that stands, its sidecar kept for the deploy's rollback.
    await writeEnvFileAsOwner(dest, ".env", "SAVED=1\n", { keepBackup: true });
    const sent: string[] = [];
    envWorker.run = async (_who, request) => {
      sent.push(request.op);
      throw new WorkerRefusalError("The file worker did nothing: it is not who it was meant to be");
    };
    const err = await writeEnvFileAsOwner(dest, ".env", "NEXT=1\n").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkerRefusalError);
    // Only the write was tried: forcing the old content back would revert the save that stands.
    expect(sent).toEqual(["write-env"]);
    expect(await Bun.file(path).text()).toBe("SAVED=1\n");
    expect(existsSync(join(dest, envBackupName(".env")))).toBe(true);
  });

  /**
   * A stand-in for the worker that leaves `sleep` running holding the worker's output, then
   * exits, as a worker its user tampered with could. Its pid goes to `pidfile`.
   */
  function leavesAChildHoldingOutput(pidfile: string) {
    const real = Bun.spawn;
    const spy = spyOn(Bun, "spawn").mockImplementation(((_argv: unknown, options: unknown) =>
      real(["sh", "-c", `sleep 30 & echo $! > '${pidfile}'; exit 0`], options as never)) as unknown as typeof Bun.spawn);
    return {
      spy,
      /** Stop the child and the stand-in, whatever the test found. */
      async cleanUp() {
        spy.mockRestore();
        const pid = Number((await Bun.file(pidfile).text().catch(() => "")).trim());
        if (pid > 0) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
      },
    };
  }

  workerTest("a deadline stops waiting for output a process left behind holds open, even though the worker has exited", async () => {
    // Only the deadline may end it: the wait for stray output is made too long to matter.
    workerTimings.drainGraceMs = 60_000;
    const stand = leavesAChildHoldingOutput(join(root, "pid"));
    const started = Date.now();
    try {
      await expect(runInWorker(me, { op: "write-env", dir: dest, name: ".env", content: "A=1\n" }, { timeoutMs: 300 }))
        .rejects.toThrow("took too long");
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      await stand.cleanUp();
    }
  });

  workerTest("a cancel stops waiting for it too, once the worker was given its time to stop", async () => {
    workerTimings.drainGraceMs = 60_000;
    workerTimings.cancelGraceMs = 200;
    const stand = leavesAChildHoldingOutput(join(root, "pid"));
    const abort = new AbortController();
    abort.abort();
    const started = Date.now();
    try {
      await expect(runInWorker(me, { op: "write-env", dir: dest, name: ".env", content: "A=1\n" }, { signal: abort.signal }))
        .rejects.toThrow("Cancelled");
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      await stand.cleanUp();
    }
  });

  workerTest("and so does the end of the worker, after a short wait, with no deadline or cancel at all", async () => {
    workerTimings.drainGraceMs = 200;
    const stand = leavesAChildHoldingOutput(join(root, "pid"));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const started = Date.now();
    try {
      await expect(runInWorker(me, { op: "write-env", dir: dest, name: ".env", content: "A=1\n" }))
        .rejects.toThrow(/stopped without an answer/);
      expect(Date.now() - started).toBeLessThan(3000);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      await stand.cleanUp();
    }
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

  workerTest("a worker stopped after its commit is killed at the deadline, and the job fails saying the result may be incomplete", async () => {
    workerTimings.postCommitMs = 200;
    const archive = join(dest, "photos.zip");
    await Bun.write(archive, makeZip([{ name: "a.txt", data: "a" }]));
    // The worker, as started, so the test can stop it as its user could.
    const realSpawn = Bun.spawn;
    let worker: ReturnType<typeof Bun.spawn> | undefined;
    const spawn = spyOn(Bun, "spawn").mockImplementation(((...args: Parameters<typeof Bun.spawn>) => {
      worker = realSpawn(...args);
      return worker;
    }) as typeof Bun.spawn);
    const job = fakeJob();
    // Its user stops it the moment the job passes its commit point: a cancel is refused from
    // then on, so only the deadline can free the slot.
    const realCommit = job.commit;
    job.commit = () => { realCommit(); worker?.kill("SIGSTOP"); };
    try {
      const err = await extractAsOwner(job, archive, dest, DEFAULT_ARCHIVE_LIMITS, "/").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(JobError);
      expect((err as Error).message).toMatch(/began publishing and was killed.*may be incomplete: check the destination folder/);
      expect(job.commits).toBe(1);
      expect(worker?.signalCode).toBe("SIGKILL");
    } finally {
      spawn.mockRestore();
      worker?.kill("SIGKILL");
    }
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

  test("a root-only env file in the owner's folder is refused, and none of it is sent to the owner's worker", async () => {
    fileWorkerPolicy.mode = "auto";
    chmodSync(root, 0o755);
    chownSync(dest, NOBODY, NOBODY);
    const path = join(dest, ".env");
    await Bun.write(path, "ROOT_SECRET=1\n");
    chmodSync(path, 0o600);
    const sent: WorkerRequest[] = [];
    envWorker.run = async (who, request, host) => { sent.push(request); return realRun(who, request, host); };
    await expect(writeEnvFileAsOwner(dest, ".env", "A=1\n")).rejects.toThrow(/permission denied/);
    expect(await Bun.file(path).text()).toBe("ROOT_SECRET=1\n");
    expect(JSON.stringify(sent)).not.toContain("ROOT_SECRET");
    expect(readdirSync(dest)).toEqual([".env"]);
  });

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
      // The refusal: the writer cannot even make its backup beside the file in a folder it may not write.
      .rejects.toThrow(/cannot be written|may not create|permission denied/);
    expect(existsSync(join(rootOnly, ".env"))).toBe(false);
  });
});
