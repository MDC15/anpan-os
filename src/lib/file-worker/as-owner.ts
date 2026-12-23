/**
 * File work in a folder, done as the folder's owner: archive jobs and env file writes.
 *
 * anpan-os runs as root, and these operations write into folders other users may be able
 * to write to. Done by root, every name in such a folder is a possible trick: a link or a
 * renamed folder swapped in between a check and a write turns root's write into a write
 * anywhere. So when the folder belongs to someone else, the work goes to a worker running
 * as that someone (see ./client), and the kernel holds it to their rights: a trick in the
 * folder can only get its author what they could already do themselves.
 *
 * A folder of root's is still worked in by this process, as before. On Linux the folder is
 * opened once and every path below it goes through /proc/self/fd/N, which leads to the
 * folder opened whatever happens to its name or the folders above it since. Elsewhere
 * (macOS) there is no such path, and an archive job goes ahead only when nobody but root
 * can change the folder or any folder above it, working through its canonical path.
 */
import { constants, type Stats } from "node:fs";
import { lstat, open, realpath, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { compressToZip, extractArchive, workspaceOptions, type ArchiveLimits, type ArchiveReporter } from "../archives";
import {
  EnvFileError, assertEnvFileName, envBackupName, envContentDigest, envNamesWithBackup, readEnvFileBytes, recoverEnvFile, writeEnvFile,
  type Recovery,
} from "../env-files";
import { JobError } from "../jobs";
import { KeyedLock } from "../keyed-lock";
import { SYSTEM_PATH } from "../platform";
import {
  WorkerRefusalError, WorkerUnavailableError, runInWorker, runWorker, workerIdentityFor, type WorkerHost, type WorkerReply,
} from "./client";
import type { Identity, WorkerRequest } from "./protocol";

/** The longest an env file write may take in a worker before it is killed. */
const ENV_WRITE_TIMEOUT_MS = 30_000;

/** Serialises changes to one env file; see envAsOwner. */
const envFileLock = new KeyedLock();

/** A folder held open: its stat as opened, and the path to reach it by from now on. */
export interface HeldFolder {
  stat: Stats;
  /** /proc/self/fd/N on Linux, which reaches the folder opened whatever its name does. */
  path: string;
  /** Whether `path` is pinned to the opened folder, or only its name. */
  pinned: boolean;
  close(): Promise<void>;
}

function sameFile(a: Stats, b: Stats | null): boolean {
  return b !== null && a.dev === b.dev && a.ino === b.ino;
}

/** Open the folder `dir` and hold it, reached through /proc on Linux. */
export async function holdFolder(dir: string): Promise<HeldFolder> {
  const handle: FileHandle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    const info = await handle.stat();
    let path = dir;
    let pinned = false;
    if (workspaceOptions.viaProc && process.platform === "linux") {
      const proc = `/proc/self/fd/${handle.fd}`;
      if (sameFile(info, await stat(proc).catch(() => null))) {
        path = proc;
        pinned = true;
      }
    }
    return { stat: info, path, pinned, close: () => handle.close().catch(() => {}) };
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
}

/**
 * Whether any of `paths` carries an access control list. An ACL can let another user add,
 * rename or remove names in a folder whose mode bits say only root may, so a folder that
 * has one is not trusted, whatever the entries say: reading them right is more than this
 * check needs to be safe. On macOS the ACL entries are listed by `ls -le` (the "+" after
 * the mode is hidden behind "@" when there are extended attributes too); on Linux the "+"
 * after the mode marks one. Anything unexpected, ls included, counts as an ACL.
 */
async function anyAcl(paths: string[]): Promise<boolean> {
  const ls = Bun.which("ls", { PATH: SYSTEM_PATH });
  if (!ls) return true;
  const macos = process.platform === "darwin";
  const proc = Bun.spawn([ls, macos ? "-ldne" : "-ldn", "--", ...paths], {
    env: { PATH: SYSTEM_PATH, LC_ALL: "C" }, stdin: "ignore", stdout: "pipe", stderr: "ignore",
  });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (code !== 0) return true;
  const lines = out.split("\n").filter(line => line !== "");
  if (macos) return lines.some(line => /^\s*\d+: /.test(line));
  return lines.some(line => /^\S{10}\+/.test(line));
}

/**
 * The canonical path of the folder `dir`, held as `held`, when no one but `trustedUid`
 * (root, outside tests) can change it or any folder above it; null otherwise.
 *
 * Each folder from the canonical path up must be owned by root or `trustedUid`, writable by
 * no one else unless sticky (as /tmp is, where others may add names but not rename or remove
 * what is not theirs), and carry no ACL (see anyAcl). The canonical path must lead to the
 * folder held. The caller then works through that path, never `dir` itself: `dir` may be a
 * link someone else can replace, which no check of where it led a moment ago can stop.
 */
export async function trustedPathTo(dir: string, held: Stats, trustedUid = 0): Promise<string | null> {
  const real = await realpath(dir).catch(() => null);
  if (!real || !sameFile(held, await lstat(real).catch(() => null))) return null;
  const chain: string[] = [];
  for (let path = real; ; path = dirname(path)) {
    const info = await lstat(path).catch(() => null);
    if (!info?.isDirectory() || (info.uid !== 0 && info.uid !== trustedUid)) return null;
    if ((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0) return null;
    chain.push(path);
    if (path === dirname(path)) break;
  }
  return (await anyAcl(chain)) ? null : real;
}

/** An archive job as these functions need it: a JobContext, or a stand-in in tests. */
export type ArchiveJob = ArchiveReporter & { readonly signal: AbortSignal };

/** What an archive job reports to a worker: the job's own progress, commit and cancel. */
function hostFor(ctx: ArchiveJob): WorkerHost {
  return {
    step: text => ctx.step(text),
    log: text => ctx.log(text),
    commit: () => ctx.commit(),
    signal: ctx.signal,
  };
}

/**
 * Run an archive operation writing into `destDir`: in a worker as the folder's owner, or in
 * this process for a folder of root's (held as described in the module comment). Resolves
 * with the path of what it made, under `destDir` as given.
 */
async function archiveAsOwner(
  ctx: ArchiveJob, destDir: string,
  request: WorkerRequest,
  here: (dest: string) => Promise<string>,
): Promise<string> {
  let held: HeldFolder;
  try {
    held = await holdFolder(destDir);
  } catch {
    throw new JobError("The destination folder no longer exists");
  }
  try {
    const who = await workerIdentityFor(held.stat);
    if (who) {
      await held.close();
      ctx.log(`Working as ${who.name ?? `uid ${who.uid}`}, the destination folder's owner`);
      const path = await runInWorker(who, request, hostFor(ctx));
      // Only ever logged and returned, but a worker's word is checked all the same.
      if (path === null || dirname(path) !== resolve(destDir)) throw new JobError("The file worker reported a result outside the destination folder");
      return path;
    }
    let workIn = held.path;
    if (!held.pinned && process.geteuid?.() === 0) {
      const trusted = await trustedPathTo(destDir, held.stat);
      if (!trusted) {
        throw new JobError(
          "This folder belongs to root, and other users can change it or a folder above it; "
          + "anpan-os does not extract or compress into it on this system. Choose a folder a user owns.",
        );
      }
      workIn = trusted;
    }
    return join(destDir, basename(await here(workIn)));
  } finally {
    await held.close();
  }
}

/** {@link extractArchive}, done as the destination folder's owner. */
export function extractAsOwner(
  ctx: ArchiveJob, archive: string, destDir: string, limits: ArchiveLimits, root: string,
): Promise<string> {
  return archiveAsOwner(ctx, destDir, { op: "extract", archive, destDir, limits, root },
    dest => extractArchive(ctx, archive, dest, limits, root));
}

/** {@link compressToZip}, done as the destination folder's owner. */
export function compressAsOwner(
  ctx: ArchiveJob, sources: string[], destDir: string, limits: ArchiveLimits, root: string,
): Promise<string> {
  return archiveAsOwner(ctx, destDir, { op: "compress", sources, destDir, limits, root },
    dest => compressToZip(ctx, sources, dest, limits, root));
}

/** The env file operations, as a worker is asked to do them. */
type EnvRequest = Extract<WorkerRequest, { op: "write-env" | "recover-env" | "read-env" }>;

/**
 * How env file requests reach a worker. Changed only by tests, to stand in for a worker
 * that says it did what it did not. A stand-in that answers with null says nothing.
 */
export const envWorker: { run(who: Identity, request: WorkerRequest, host?: WorkerHost): Promise<WorkerReply | null> } = { run: runWorker };

/** What an operation that reports nothing reports. */
const NOTHING: WorkerReply = { path: null, recovery: null, content: null };

/** One env file, its folder held and its lock taken, for the operations on it. */
interface LockedEnvFile {
  name: string;
  /** The stack folder, as an absolute path, for requests to a worker (which starts in `/`). */
  dir: string;
  /** The folder held (see HeldFolder), for this process's own reads. */
  heldPath: string;
  /** Do `request` as the folder's owner: in a worker, or here for a folder of root's. */
  run(request: EnvRequest): Promise<WorkerReply>;
}

/** Do `request` in this process, in the folder reached as `dir`. */
async function envHere(request: EnvRequest, dir: string): Promise<WorkerReply> {
  switch (request.op) {
    case "write-env":
      await writeEnvFile(dir, request.name, request.content);
      return NOTHING;
    case "recover-env":
      return { ...NOTHING, recovery: await recoverEnvFile(dir, request.name, { discard: request.discard, force: request.force, next: request.next }) };
    case "read-env": {
      const bytes = await readEnvFileBytes(dir, request.name, request.maxBytes);
      return { ...NOTHING, content: bytes === null ? null : bytes.toString("utf8") };
    }
  }
}

/**
 * Run `body` on the env file `name` in the stack folder `dir`, holding the file's lock
 * throughout: every write and recovery of one sequence happens in one hold, so no other
 * change to the file comes between them. KeyedLock is not reentrant; `body` uses only what
 * it is given, never the public functions below.
 */
async function withEnvFile<T>(given: string, name: string, body: (file: LockedEnvFile) => Promise<T>): Promise<T> {
  // Refused here too, so a bad name never costs a worker.
  assertEnvFileName(name);
  // Absolute, once: a worker starts in `/`, so a relative folder would name another place there
  // than the one this process holds. Every request of the sequence carries this one.
  const dir = resolve(given);
  const held = await holdFolder(dir);
  try {
    // One change to a file at a time, from the open to the last byte, worker included (it
    // has exited, or been killed, when runInWorker returns). A save writes in place, so two
    // at once could leave the end of one behind the other, or a run of NULs. Keyed by the
    // folder held rather than its spelling, so two names for one folder share the lock.
    return await envFileLock.run(`${held.stat.dev}:${held.stat.ino}/${name}`, async () => {
      const who = await workerIdentityFor(held.stat);
      return body({
        name, dir, heldPath: held.path,
        run: async request => {
          if (who) return (await envWorker.run(who, request, { timeoutMs: ENV_WRITE_TIMEOUT_MS })) ?? NOTHING;
          return envHere(request, held.path);
        },
      });
    });
  } finally {
    await held.close();
  }
}

/**
 * Write `content` to the env file, check it is there, and undo the write if anything went
 * wrong but a refusal. Called with the file's lock held.
 *
 * The check is this process's own read (readEnvFileBytes, as the env file routes read),
 * compared byte for byte: a worker runs as a user who may tamper with it, so its "done" is
 * not taken as proof. It shows the bytes were there when read, not that they stay: the
 * folder's owner can change their file at any time after.
 *
 * The writer leaves the sidecar of what the file held (see writeEnvFile), and it stays
 * through the worker's completion and this check: a worker that dies before it answers, or
 * a close that fails, leaves the means to put the file back. Only once the read-back
 * verifies is it done with (unless `keepBackup`: a deploy keeps it until its own checks pass),
 * in the same hold of the lock: marked done, then removed (see recoverEnvFile with `discard`).
 * The save is acknowledged only then. A sidecar that is neither marked nor removed would still
 * describe the write, and could later replay the old bytes over what came after it; so if that
 * fails, the save fails too and is put back like any other failure. If it turns out the
 * sidecar had been marked or removed after all (its worker did that and then died), there is
 * nothing to put back from, the file holds what was verified, and the save stands.
 *
 * A refusal (an EnvFileError), a worker that never started and one that said it did nothing
 * (a WorkerRefusalError) are decided before a byte is written and passed on as they are:
 * putting back then could undo an earlier save that stands. Any other failure may have left
 * the file partly written (a worker killed for overrunning its time cannot undo itself), so
 * the old content is put back from the sidecar by force, whatever the file holds. The force is
 * bound to this write by the digest of its content: a sidecar recording other new bytes was
 * left by an earlier save that this one never got as far as settling, and is only settled.
 * That happens in the folder, as its owner: none of the old content passes through this process.
 */
async function writeChecked(file: LockedEnvFile, content: string, keepBackup: boolean): Promise<void> {
  const { name } = file;
  const backupName = envBackupName(name);
  let failure: unknown;
  let verified = false;
  try {
    await file.run({ op: "write-env", dir: file.dir, name, content });
    const now = await readEnvFileBytes(file.heldPath, name, Buffer.byteLength(content, "utf8")).catch((err: unknown) => {
      throw new Error(`${name} could not be read back after it was written: ${err instanceof Error ? err.message : String(err)}`);
    });
    if (now === null || !now.equals(Buffer.from(content, "utf8"))) {
      throw new Error(`${name} did not hold what was written to it when read back, so it was not saved`);
    }
    verified = true;
    if (keepBackup) return;
    await file.run({ op: "recover-env", dir: file.dir, name, discard: true, force: false }).catch((err: unknown) => {
      throw new Error(
        `${name} was written, but ${backupName} could neither be marked as done nor removed (${err instanceof Error ? err.message : String(err)}), `
        + `so the save could not be made to stand`,
        { cause: err },
      );
    });
    return;
  } catch (err) {
    // A refusal, a worker that never started, or one that did nothing, changed nothing: there
    // is nothing to put back, and what was kept of an earlier save is not this save's to revert.
    if (!verified && (err instanceof EnvFileError || err instanceof WorkerUnavailableError || err instanceof WorkerRefusalError)) throw err;
    failure = err;
  }
  let recovery: Recovery | null;
  try {
    ({ recovery } = await file.run({ op: "recover-env", dir: file.dir, name, discard: false, force: true, next: envContentDigest(content) }));
  } catch (again) {
    const reason = failure instanceof Error ? failure.message : String(failure);
    const why = again instanceof Error ? again.message : String(again);
    throw new Error(
      verified
        ? `${reason}. ${name} holds what was written, and putting back what it held failed too (${why}); ${backupName} is settled by the file's state before the next change to ${name}.`
        : `${reason}. ${name} may be left partly written, and putting back what it held failed too (${why}); it is put back from ${backupName} before the next change to ${name}.`,
      // The write's own failure leads the message; the recovery's is the cause.
      { cause: again },
    );
  }
  // Verified, and its sidecar found gone or done with: it was marked or removed after all, so
  // nothing can put the old bytes back over it, and the save stands.
  if (verified && (recovery === "none" || recovery === "discarded")) {
    console.warn(`[env-files] ${name} was saved; ${backupName} was done with, though the request for it did not say so`);
    return;
  }
  // Only a file that was really put back is undone: with no sidecar there was nothing to put it
  // back from, and a deploy's rollback must try again.
  if (isUndone(recovery) && failure !== null && typeof failure === "object") undone.add(failure);
  throw failure;
}

/** Failures of a save whose file was put back from its sidecar: nothing is left for a rollback. */
const undone = new WeakSet<object>();

/** Whether a forced recovery found a sidecar and did what it says: the file is as it was. */
function isUndone(recovery: Recovery | null): boolean {
  // Not `discarded`: that is a sidecar dropped unread (not a whole one, or one already done
  // with), which put nothing back.
  return recovery === "restored" || recovery === "removed";
}

/**
 * Whether `err`, thrown by {@link writeEnvFileAsOwner}, is of a save that failed after
 * writing and was then put back from its sidecar. A deploy leaves such a file out of its
 * rollback: its sidecar is gone, having done its work, and the file is as it was.
 */
export function writeWasUndone(err: unknown): boolean {
  return typeof err === "object" && err !== null && undone.has(err);
}

/**
 * {@link writeEnvFile}, done as the stack folder's owner, checked by reading it back, and
 * undone if it fails part way (see writeChecked). With `keepBackup`, the sidecar of what the
 * file held stays after a successful write, for a deploy to roll back to with
 * {@link rollbackEnvFileAsOwner} or drop with {@link discardEnvBackupAsOwner}.
 */
export function writeEnvFileAsOwner(dir: string, name: string, content: string, options: { keepBackup?: boolean } = {}): Promise<void> {
  return withEnvFile(dir, name, file => writeChecked(file, content, options.keepBackup ?? false));
}

/**
 * Put the env file back as it was before the write that kept a sidecar of it, whatever it
 * holds now: {@link recoverEnvFile} with `force`, done as the stack folder's owner. A
 * deploy's rollback, of a file that deploy wrote.
 *
 * Fails when the sidecar is not there (the folder's owner can remove it): the old content is
 * kept nowhere else, so the file still holds what the deploy wrote and must not be reported
 * as put back.
 */
export function rollbackEnvFileAsOwner(dir: string, name: string): Promise<void> {
  return withEnvFile(dir, name, async file => {
    const { recovery } = await file.run({ op: "recover-env", dir: file.dir, name, discard: false, force: true });
    if (isUndone(recovery)) return;
    const backup = envBackupName(name);
    throw new EnvFileError(
      recovery === "none"
        ? `${name} could not be put back: ${backup}, which kept what it held before this deploy, is gone, so it still holds what the deploy wrote`
        : recovery === "discarded"
          ? `${name} could not be put back: ${backup}, which kept what it held before this deploy, could not be read as one, so it still holds what the deploy wrote`
          : `${name} may not have been put back: the file worker did not say it was`,
      422,
    );
  });
}

/**
 * The env file `name` as the stack folder's owner reads it: its text, or null when there is
 * none. A link, or a file the owner may not read, is refused (an EnvFileError, or the reason
 * the read failed), and more than `maxBytes` is an error. Nothing is read with this process's
 * rights, root's included: what the owner could not read is not read for them.
 */
export function readEnvFileAsOwner(dir: string, name: string, maxBytes: number): Promise<string | null> {
  return withEnvFile(dir, name, async file => {
    const { content } = await file.run({ op: "read-env", dir: file.dir, name, maxBytes });
    // A worker's word is checked: what it sends back is never more than was asked for, counted
    // as the bytes it stands for (a character may take up to four).
    if (content !== null && Buffer.byteLength(content, "utf8") > maxBytes) throw new Error(`The file worker sent more of ${name} than was asked for`);
    return content;
  });
}

/** Drop the sidecar a deploy's write kept, once the deploy has succeeded. */
export function discardEnvBackupAsOwner(dir: string, name: string): Promise<void> {
  return withEnvFile(dir, name, async file => { await file.run({ op: "recover-env", dir: file.dir, name, discard: true, force: false }); });
}

/**
 * Settle every env file in the stack folder `dir` that has a sidecar: whatever an
 * interrupted save left is put right, and a save that finished is left as it is. Run before
 * anything reads the env files (Compose, the editor) or a deploy reads what it is to change,
 * so none of them takes a half-written file for the file. Each is settled under its own lock
 * and by the folder's owner, as any other change to it is (see recoverEnvFile).
 *
 * Only for a stack no job and no save is working on: a deploy keeps its sidecars until its
 * own checks pass, and settling one then would judge a write still under way.
 *
 * With `only`, just those names: a job settles the files its stack uses, so that a sidecar
 * of a name the stack never reads (which anyone who can add names to the folder can make
 * invalid) cannot stop it. Without, every one that shows (the editor shows them all).
 *
 * Throws what the first file that cannot be settled throws (a sidecar anpan-os did not
 * make is refused, for one): the caller must not go on as if the files were whole.
 */
export async function settleEnvFiles(dir: string, only?: ReadonlySet<string>): Promise<void> {
  for (const name of await envNamesWithBackup(resolve(dir))) {
    if (only && !only.has(name)) continue;
    await withEnvFile(dir, name, async file => { await file.run({ op: "recover-env", dir: file.dir, name, discard: false, force: false }); });
  }
}
