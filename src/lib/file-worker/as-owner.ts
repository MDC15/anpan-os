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
  EnvFileError, MAX_ENV_FILE_BYTES, assertEnvFileName, envTextOf, readEnvFileBytes, readEnvFileWithId, removeEnvFile, writeEnvFile,
  type FileId,
} from "../env-files";
import { JobError } from "../jobs";
import { KeyedLock } from "../keyed-lock";
import { SYSTEM_PATH } from "../platform";
import { runInWorker, runWorker, workerIdentityFor, type WorkerHost, type WorkerReply } from "./client";
import type { Identity, WorkerRequest } from "./protocol";

/** The longest an env file operation may take in a worker before it is killed. */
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
type EnvRequest = Extract<WorkerRequest, { op: "write-env" | "read-env" | "remove-env" }>;

/**
 * How env file requests reach a worker. Changed only by tests, to stand in for a worker
 * that says it did what it did not. A stand-in that answers with null says nothing.
 */
export const envWorker: { run(who: Identity, request: WorkerRequest, host?: WorkerHost): Promise<WorkerReply | null> } = { run: runWorker };

/** What an operation that reports nothing reports. */
const NOTHING: WorkerReply = { path: null, content: null, id: null };

/** One env file, its folder held and its lock taken, for the operations on it. */
interface LockedEnvFile {
  name: string;
  /** The stack folder, as an absolute path, for requests to a worker (which starts in `/`). */
  dir: string;
  /** The folder as this process reaches it (see HeldFolder), for its own reads. */
  heldPath: string;
  /** The uid of the folder's owner, as the folder held: whom `run` works as (root: this process). */
  ownerUid: number;
  /** Whether `run` hands requests to a worker running as the owner (else this process does them). */
  byWorker: boolean;
  /** Do `request` as the folder's owner: in a worker, or here for a folder of root's. */
  run(request: EnvRequest): Promise<WorkerReply>;
}

/** Do `request` in this process, in the folder reached as `dir`. */
async function envHere(request: EnvRequest, dir: string): Promise<WorkerReply> {
  switch (request.op) {
    case "write-env":
      return { ...NOTHING, id: await writeEnvFile(dir, request.name, request.content) };
    case "remove-env":
      await removeEnvFile(dir, request.name, request.id);
      return NOTHING;
    case "read-env": {
      const bytes = await readEnvFileBytes(dir, request.name, request.maxBytes);
      return { ...NOTHING, content: bytes === null ? null : envTextOf(bytes, request.name) };
    }
  }
}

/**
 * Run `body` on the env file `name` in the stack folder `dir`, holding the file's lock
 * throughout, so a write and the read that checks it are not split by another change made
 * through anpan-os. KeyedLock is not reentrant; `body` uses only what it is given, never the
 * public functions below.
 *
 * A folder of root's is worked in by this process. Where it cannot be held through /proc
 * (macOS), and this process is root, it goes through only a path nobody but root can change
 * (see trustedPathTo), as an archive job does: O_NOFOLLOW guards only the last name, and a
 * link swapped in for a folder above would otherwise lead root's reads and writes elsewhere.
 * Otherwise it is refused.
 */
async function withEnvFile<T>(given: string, name: string, body: (file: LockedEnvFile) => Promise<T>): Promise<T> {
  // Refused here too, so a bad name never costs a worker.
  assertEnvFileName(name);
  // Absolute, once: a worker starts in `/`, so a relative folder would name another place there
  // than the one this process holds. Every request of the sequence carries this one.
  const dir = resolve(given);
  const held = await holdFolder(dir);
  try {
    // Keyed by the folder held rather than its spelling, so two names for one folder share the lock.
    return await envFileLock.run(`${held.stat.dev}:${held.stat.ino}/${name}`, async () => {
      const who = await workerIdentityFor(held.stat);
      let here = held.path;
      if (!who && !held.pinned && process.geteuid?.() === 0) {
        const trusted = await trustedPathTo(dir, held.stat);
        if (!trusted) {
          throw new EnvFileError(
            "This stack folder belongs to root, and other users can change it or a folder above it; "
            + "anpan-os does not read or write its env files on this system. Give the folder to a user, or fix its permissions",
            422,
          );
        }
        here = trusted;
      }
      return body({
        name, dir, heldPath: here, ownerUid: held.stat.uid, byWorker: Boolean(who),
        run: async request => {
          if (who) return (await envWorker.run(who, request, { timeoutMs: ENV_WRITE_TIMEOUT_MS })) ?? NOTHING;
          return envHere(request, here);
        },
      });
    });
  } finally {
    await held.close();
  }
}

/**
 * {@link writeEnvFile}, done as the stack folder's owner, then checked: this process reads
 * the file back itself (the GET route's safe opens) and compares it byte for byte. A worker
 * runs as a user who may tamper with it, so its "done" is not taken as proof. The check shows
 * the bytes were there when read, not that they stay: the folder's owner can change their
 * file at any time after.
 *
 * The write itself is a rename of a whole new file over the old, so whatever fails, the file
 * is the old one or the new one, never part of each; nothing is undone here. Resolves with
 * the identity of the file read back (see {@link FileId}), by which a deploy that created it
 * knows it again for its rollback.
 *
 * `onWritten`, if given, is called with the identity of the file the writer says it renamed
 * into place, as soon as it answers and before the read-back: a deploy that created the file
 * then knows it even when the read-back fails (an I/O error, other bytes), and its rollback can
 * remove it. That identity is the word of a worker its owner may tamper with; that is the owner
 * working against their own files, out of scope (see docs/per-user-worker.md), and a removal
 * still compares it with the file at the name, so another file put there is left.
 *
 * Content over {@link MAX_ENV_FILE_BYTES} is refused before anything is asked of anyone.
 *
 * With `readAs` (content that is, or is built on, what {@link snapshotEnvFileAsOwner} read: a
 * rollback putting it back, a redeploy adding platform defaults to it), the write goes ahead
 * only while the folder still belongs to that uid: the content was read as them, and is not
 * handed to whoever owns the folder now. Checked on the folder held, which is also what picks
 * the worker, before anything carrying the content is sent; refused, nothing is.
 */
export function writeEnvFileAsOwner(
  dir: string, name: string, content: string, readAs?: number, onWritten?: (id: FileId) => void,
): Promise<FileId> {
  const size = Buffer.byteLength(content, "utf8");
  if (size > MAX_ENV_FILE_BYTES) {
    return Promise.reject(new EnvFileError(
      `${name} would hold ${size} bytes, and an env file may hold at most ${MAX_ENV_FILE_BYTES} (1 MiB); it was not saved`, 422,
    ));
  }
  return withEnvFile(dir, name, async file => {
    if (readAs !== undefined && file.ownerUid !== readAs) {
      throw new EnvFileError(
        `${name} was read as the stack folder's owner, uid ${readAs}, and the folder now belongs to uid ${file.ownerUid}; `
        + "what it held is not handed to another user, so it was not written",
        422,
      );
    }
    // The content goes to a process the folder's owner runs. A file at the name that is not
    // theirs (a root-only .env in their folder, say) would be refused by the writer, but only
    // after it had the new content: so it is refused here first, from its metadata alone.
    if (file.byWorker) {
      const at = await lstat(join(file.heldPath, name)).catch((err: unknown) => {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      });
      if (at && at.uid !== file.ownerUid) {
        throw new EnvFileError(`${name} belongs to another user; change its owner first. It was not saved`, 422);
      }
    }
    const { id } = await file.run({ op: "write-env", dir: file.dir, name, content });
    if (id !== null) onWritten?.(id);
    const expected = Buffer.from(content, "utf8");
    // At most the expected length and one byte more is read: anything larger is not it.
    const now = await readEnvFileWithId(file.heldPath, name, expected.length).catch((err: unknown) => {
      throw new Error(`${name} could not be read back after it was written: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    });
    if (now === null || !now.bytes.equals(expected)) {
      throw new Error(`${name} did not hold what was written to it when read back, so it was not saved`);
    }
    return now.id;
  });
}

/**
 * The env file `name` as the stack folder's owner reads it: its text, or null when there is
 * none. A link, or a file the owner may not read, is refused (an EnvFileError, or the reason
 * the read failed), and more than `maxBytes` is an error. Nothing is read with this process's
 * rights, root's included: what the owner could not read is not read for them.
 */
export async function readEnvFileAsOwner(dir: string, name: string, maxBytes: number): Promise<string | null> {
  return (await snapshotEnvFileAsOwner(dir, name, maxBytes)).content;
}

/** What {@link snapshotEnvFileAsOwner} read: the text (null: no file), and as whom. */
export interface EnvFileSnapshot {
  content: string | null;
  /** The uid of the stack folder's owner the read was done as (root: this process). */
  ownerUid: number;
}

/**
 * {@link readEnvFileAsOwner}, also saying whose the folder was when it was read: a redeploy
 * keeps both, and its rollback hands the text back only to that same owner (the `readAs` of
 * {@link writeEnvFileAsOwner}).
 */
export function snapshotEnvFileAsOwner(dir: string, name: string, maxBytes: number): Promise<EnvFileSnapshot> {
  return withEnvFile(dir, name, async file => {
    const { content } = await file.run({ op: "read-env", dir: file.dir, name, maxBytes });
    // A worker's word is checked: what it sends back is bounded by what was asked for. The
    // worker reads at most `maxBytes` bytes and refuses any that are not UTF-8 (envTextOf), so
    // the text is exactly those bytes, counted as UTF-8.
    if (content !== null && Buffer.byteLength(content, "utf8") > maxBytes) throw new Error(`The file worker sent more of ${name} than was asked for`);
    return { content, ownerUid: file.ownerUid };
  });
}

/**
 * Remove the env file `name` if it is still the file `id`, done as the stack folder's owner
 * (see removeEnvFile): a deploy's rollback of a file it created. Anything else at the name
 * is refused and left as it is.
 */
export function removeEnvFileAsOwner(dir: string, name: string, id: FileId): Promise<void> {
  return withEnvFile(dir, name, async file => { await file.run({ op: "remove-env", dir: file.dir, name, id }); });
}
