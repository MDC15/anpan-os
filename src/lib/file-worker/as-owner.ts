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
import { EnvFileError, readEnvFile, removeEnvFile, writeEnvFile, assertEnvFileName } from "../env-files";
import { JobError } from "../jobs";
import { KeyedLock } from "../keyed-lock";
import { SYSTEM_PATH } from "../platform";
import { runInWorker, workerIdentityFor, type WorkerHost } from "./client";
import type { WorkerRequest } from "./protocol";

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

/**
 * Run an env file operation in the stack folder `dir`: in a worker as the folder's owner,
 * or in this process, through the held folder, for a folder of root's.
 */
async function envAsOwner(
  dir: string, name: string, request: WorkerRequest, here: (dir: string) => Promise<void>,
): Promise<void> {
  const held = await holdFolder(dir);
  try {
    // One change to a file at a time, from the open to the last byte, worker included (it
    // has exited, or been killed, when runInWorker returns). A save writes in place, so two
    // at once could leave the end of one behind the other, or a run of NULs. Keyed by the
    // folder held rather than its spelling, so two names for one folder share the lock.
    await envFileLock.run(`${held.stat.dev}:${held.stat.ino}/${name}`, async () => {
      const who = await workerIdentityFor(held.stat);
      if (who) {
        await held.close();
        await runInWorker(who, request, { timeoutMs: ENV_WRITE_TIMEOUT_MS });
        return;
      }
      await here(held.path);
    });
  } finally {
    await held.close();
  }
}

/** {@link writeEnvFile}, done as the stack folder's owner. */
export async function writeEnvFileAsOwner(dir: string, name: string, content: string): Promise<void> {
  // Refused here too, so a bad name never costs a worker.
  assertEnvFileName(name);
  return envAsOwner(dir, name, { op: "write-env", dir, name, content }, held => writeEnvFile(held, name, content));
}

/** {@link removeEnvFile}, done as the stack folder's owner. */
export async function removeEnvFileAsOwner(dir: string, name: string): Promise<void> {
  assertEnvFileName(name);
  return envAsOwner(dir, name, { op: "remove-env", dir, name }, held => removeEnvFile(held, name));
}

/** The operations {@link saveEnvFileKeepingOld} performs; replaced in tests. */
interface SaveOps {
  /** The save itself. */
  write?: (dir: string, name: string, content: string) => Promise<void>;
  /** Putting the old state back: its content, or null for the file not having existed. */
  restore?: (dir: string, name: string, before: string | null) => Promise<void>;
}

/**
 * Write the env file `name` for a save outside any deploy, and put back what it held if the
 * write fails in a way that may have changed it.
 *
 * A write is in place, so one that fails part way (a worker killed for overrunning its time
 * cannot put the old content back itself) leaves the new content over the start of the old.
 * A deploy takes a snapshot first and rolls back from it; this does the same for a plain save.
 * A refusal (an EnvFileError) is decided before a byte is written, and is passed on as it is,
 * with nothing put back. If the old content cannot be put back either, the error says so.
 */
export async function saveEnvFileKeepingOld(
  dir: string, name: string, content: string, ops: SaveOps = {},
): Promise<void> {
  const write = ops.write ?? writeEnvFileAsOwner;
  const restore = ops.restore ?? ((d, n, before) => before === null ? removeEnvFileAsOwner(d, n) : writeEnvFileAsOwner(d, n, before));
  // Read by the server itself, as the env file routes read it (see readEnvFile), and before
  // the write. A refusal here is the same one the write would have given.
  const before = await readEnvFile(dir, name);
  try {
    await write(dir, name, content);
  } catch (err) {
    if (err instanceof EnvFileError) throw err;
    const reason = err instanceof Error ? err.message : String(err);
    let putBack = true;
    try {
      await restore(dir, name, before);
    } catch {
      putBack = false;
    }
    throw new Error(
      putBack ? reason : `${reason}. ${name} could not be put back as it was and may be left partly written: check it.`,
      { cause: err },
    );
  }
}
