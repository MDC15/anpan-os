/**
 * Reading, writing and listing the env files in a stack folder: `.env` and any `*.env`.
 *
 * anpan-os runs as root, and these routes take a file name from the request. So every
 * operation here:
 * - accepts only a name {@link isEnvFileName} passes, a plain basename directly in the
 *   stack folder;
 * - refuses a name that is a symbolic link, or anything but a regular file. A link in a
 *   stack folder (planted there by whoever can write to it) would otherwise turn "save this
 *   env file" into "overwrite whatever the link points at" with root's rights;
 * - reads with O_NOFOLLOW, so a link swapped in after a check is still not followed, and
 *   writes to a new file beside the target and renames it over, which replaces the entry
 *   itself and never writes through one.
 *
 * Env files hold secrets, so a save keeps the file's mode and owner, and a new one is 0600,
 * owned by the stack folder's owner.
 *
 * Writes and removals in a folder that belongs to another user run in a file worker as that
 * user (see file-worker/as-owner), so the kernel holds them to that user's rights, and the
 * file a save renames into place is already that user's. These functions are what the
 * worker, and the server in a folder of root's, run.
 */
import { constants, type BigIntStats, type Stats } from "node:fs";
import { access, lstat, open, readdir, rename, rm, stat, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { COMPOSE_FILE } from "./compose-cmd";
import { envFileRefs, isEnvFileName, sortEnvFiles } from "../constants/env-file";

/** Mode of an env file anpan-os creates: owner only, as it may hold passwords. */
const NEW_FILE_MODE = 0o600;

/**
 * The most an env file saved through anpan-os may hold, in bytes of UTF-8: 1 MiB. A redeploy
 * keeps what each env file it changes held, to put back if it fails, and reads at most this
 * much for it; a save may not make a file a redeploy could then never replace. The owner's
 * worker sends the content as one line of its protocol, which caps at 8 MiB even for text
 * the JSON has to escape. A real env file is a few kilobytes.
 */
export const MAX_ENV_FILE_BYTES = 1024 * 1024;

/** A refusal with the status a route should answer with. */
export class EnvFileError extends Error {
  constructor(message: string, readonly status: 404 | 422, options?: ErrorOptions) {
    super(message, options);
    this.name = "EnvFileError";
  }
}

const notRegular = (name: string) =>
  new EnvFileError(`${name} is a link or not a regular file; anpan-os does not read or write through it`, 422);

/** Throw unless `name` is an env file name anpan-os will touch. */
export function assertEnvFileName(name: string): void {
  if (!isEnvFileName(name)) {
    throw new EnvFileError(`"${name}" is not an env file name: use .env or a plain name ending in .env (letters, digits, ".", "_", "-")`, 422);
  }
}

function errnoOf(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

/**
 * Which file a name led to, as `<dev>:<ino>:<ctime in ns>` in decimal: what tells a file
 * apart from another that took its name since. The change time too, because a file removed
 * and another made at once often gets the freed inode number back; a file whose owner,
 * mode or links changed since counts as another as well, which errs on the side of leaving
 * it. A string, as these may not fit a double, and it crosses the worker protocol as it is.
 */
export type FileId = string;

/** The identity of a file, from a stat of it taken with `bigint: true`. */
function idOf(info: BigIntStats): FileId {
  return `${info.dev}:${info.ino}:${info.ctimeNs}`;
}

/** Whether `value` reads as a {@link FileId}. */
export function isFileId(value: unknown): value is FileId {
  return typeof value === "string" && /^\d{1,20}:\d{1,20}:\d{1,30}$/.test(value);
}

/**
 * The env file `name` in `dir`, or null when there is none.
 *
 * Opened with O_NOFOLLOW: a link fails to open (ELOOP; EMLINK on the BSDs) rather than
 * being read through, even one swapped in a moment ago. O_NONBLOCK keeps a FIFO by that
 * name from hanging the request; it is refused by the regular-file check that follows.
 */
export async function readEnvFile(dir: string, name: string): Promise<string | null> {
  const bytes = await readEnvFileBytes(dir, name);
  // Strict, as for a rollback: the editor saves what it shows, so a file read leniently would
  // be saved back with each invalid byte as U+FFFD. One that is not UTF-8 is refused instead.
  return bytes === null ? null : envTextOf(bytes, name);
}

/** Strict: a byte that is not UTF-8 throws rather than turning into U+FFFD; a BOM is kept. */
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * The env file `name`'s bytes as text that turns back into exactly these bytes, for a read
 * whose text may be written back (a redeploy's rollback keeps the old content as text). A file
 * that is not valid UTF-8 is refused: decoded leniently, each invalid byte would come back as
 * U+FFFD, and a rollback reported as done would have changed the file.
 */
export function envTextOf(bytes: Buffer, name: string): string {
  try {
    return STRICT_UTF8.decode(bytes);
  } catch (err) {
    throw new EnvFileError(`${name} is not UTF-8 text, so anpan-os cannot keep it as it is; it was not changed`, 422, { cause: err });
  }
}

/**
 * {@link readEnvFile}, as the bytes on disk. With `maxBytes`, a file that holds more is
 * refused, and at most `maxBytes + 1` bytes are ever read from it.
 */
export async function readEnvFileBytes(dir: string, name: string, maxBytes?: number): Promise<Buffer | null> {
  return (await readEnvFileWithId(dir, name, maxBytes))?.bytes ?? null;
}

/**
 * {@link readEnvFileBytes}, with the identity of the file read (see {@link FileId}), taken
 * from the same handle: for checking what a save left, and knowing which file it was.
 */
export async function readEnvFileWithId(dir: string, name: string, maxBytes?: number): Promise<{ bytes: Buffer; id: FileId } | null> {
  assertEnvFileName(name);
  let handle;
  try {
    handle = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    const code = errnoOf(err);
    if (code === "ENOENT") return null;
    if (code === "ELOOP" || code === "EMLINK") throw notRegular(name);
    throw err;
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) throw notRegular(name);
    if (maxBytes === undefined) return { bytes: await handle.readFile(), id: idOf(info) };
    const bytes = await readBounded(handle, maxBytes);
    if (bytes === null) throw new Error(`${name} is larger than the ${maxBytes} bytes asked for`);
    return { bytes, id: idOf(info) };
  } finally {
    await handle.close();
  }
}

/** How much of a file is asked of the kernel at a time by {@link readBounded}. */
const READ_CHUNK = 64 * 1024;

/**
 * The whole content of the file open as `handle`, or null when it holds more than
 * `maxBytes`. The limit applies to the reads themselves, not to a size looked at first: the
 * file's owner may grow it at any moment, and what is asked for is never more than
 * `maxBytes + 1` bytes in all, so nothing larger is loaded.
 */
async function readBounded(handle: FileHandle, maxBytes: number): Promise<Buffer | null> {
  const limit = maxBytes + 1;
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < limit) {
    const want = Math.min(READ_CHUNK, limit - total);
    const chunk = Buffer.allocUnsafe(want);
    const { bytesRead } = await handle.read(chunk, 0, want, total);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    total += bytesRead;
  }
  return total > maxBytes ? null : Buffer.concat(chunks, total);
}

/**
 * The hidden name a save of `name` writes to before it renames it into place. It starts with
 * a dot and does not end in `.env`, so it is never listed, read or written as an env file.
 */
export function envTempName(name: string): string {
  return `.${name}.anpan-tmp-${crypto.randomUUID().replaceAll("-", "")}`;
}

/** A refusal for want of permission, saying so in a person's words. */
function permissionDenied(name: string, err: unknown): EnvFileError {
  return new EnvFileError(`${name} cannot be written: permission denied`, 422, { cause: err });
}

/**
 * Write `content` to the env file `name` in `dir`, which must exist.
 *
 * Written to a new file in the same folder and renamed over the target: the rename replaces
 * the directory entry in one step, so a reader sees the old file or the new one, never half
 * of either, and a write that fails before it leaves the target exactly as it was. A link put
 * at the name after the look below is replaced, not written through.
 *
 * What may be at the name: nothing (the file is created), or a regular file with no other
 * hard link (replaced; the other name would silently keep the old content) that the writer may
 * write to (a read-only file is refused, as a write in place would be). A link, a folder, a
 * FIFO or anything else is refused, with nothing written.
 *
 * **The owner rule.** The new file is made by whoever does the write, so it is theirs. In a
 * folder of another user's that is a worker running as that user (see file-worker/as-owner),
 * and the file it replaces is theirs too. An existing file that belongs to someone else is
 * refused rather than handed to the writer: "change its owner first". Only root, the server
 * itself in a folder of root's, may keep another owner on the new file (fchown), as it did
 * before workers. The group is kept the same way, and when it cannot be (a group the writer is
 * not in), the save is refused too. The mode is the old file's permission bits, or 0600.
 *
 * The temporary file is created (O_EXCL|O_NOFOLLOW, so it is a file this call made), given
 * its owner and mode, and written all through one open handle, never by its path: whoever can
 * write to the folder can swap the temporary name for a link once it exists, and a chmod by
 * path would then reach the link's target. Owner, then mode, then content, so the content
 * never sits in a file open to a group it was not meant for. It is synced before the rename,
 * and the folder after, so the new name outlasts a power cut along with its content.
 *
 * Any failure removes the temporary file this call made; the target is untouched. A write
 * killed outright (its worker past its time limit) can leave that hidden file behind, which is
 * harmless and never listed. Extended attributes and ACLs on the old file are not carried
 * over: the new file is a new file.
 *
 * Resolves with the identity of the file it renamed into place (see {@link FileId}), taken
 * from the handle it wrote through, after the rename (which changes the change time), so it
 * names that file and no other that took the name since.
 */
export async function writeEnvFile(dir: string, name: string, content: string): Promise<FileId> {
  assertEnvFileName(name);
  const target = join(dir, name);
  const current = await lstat(target).catch((err: unknown) => {
    if (errnoOf(err) === "ENOENT") return null;
    throw err;
  });
  if (current) {
    if (!current.isFile()) throw notRegular(name);
    if (current.nlink > 1) {
      throw new EnvFileError(`${name} has other hard links; a save would leave them holding the old content, so it was not saved`, 422);
    }
    const me = process.geteuid?.();
    if (me !== undefined && me !== 0 && current.uid !== me) {
      throw new EnvFileError(`${name} belongs to another user; change its owner first. It was not saved`, 422);
    }
    // The rename would replace a file its owner made read-only (0400, say) as easily as any
    // other, since it needs only the folder's rights. A save is a write to the file, so the
    // file's own rights decide. Asked as the writer: the worker runs as the owner, real uid
    // and all; root, the server in a folder of root's, may write any file and saves as before.
    await access(target, constants.W_OK).catch((err: unknown) => {
      if (errnoOf(err) === "EACCES" || errnoOf(err) === "EPERM") {
        throw new EnvFileError(`${name} is read-only; it was not saved`, 422, { cause: err });
      }
      throw err;
    });
  }
  // A new file's owner comes from the folder. stat, not lstat: `dir` is the stack folder
  // anpan-os itself resolved (or holds), and only its owner's ids are read from it.
  const owner = current ?? await stat(dir);

  const tmp = join(dir, envTempName(name));
  let handle: FileHandle | undefined;
  let made = false;
  let id: FileId;
  try {
    try {
      handle = await open(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, NEW_FILE_MODE);
    } catch (err) {
      if (errnoOf(err) === "EACCES" || errnoOf(err) === "EPERM") throw permissionDenied(name, err);
      throw err;
    }
    made = true;
    await giveOwner(handle, owner, name, current !== null);
    // The mode given to open is masked by the umask; this sets it exactly.
    await handle.chmod(current ? current.mode & 0o777 : NEW_FILE_MODE);
    const bytes = Buffer.from(content, "utf8");
    for (let done = 0; done < bytes.length;) {
      const { bytesWritten } = await handle.write(bytes, done, bytes.length - done, done);
      done += bytesWritten;
    }
    await handle.sync();
    try {
      await rename(tmp, target);
    } catch (err) {
      if (errnoOf(err) === "EACCES" || errnoOf(err) === "EPERM") throw permissionDenied(name, err);
      throw err;
    }
    made = false;
    // The handle is still the file just renamed into place, whatever has taken either name
    // since: its identity is read from it, never by name.
    id = idOf(await handle.stat({ bigint: true }));
    // The file is whole and in place (synced before the rename): a close that fails must not
    // lose the identity a rollback needs to remove it again.
    const done = handle;
    handle = undefined;
    await done.close().catch(() => {});
  } catch (err) {
    await handle?.close().catch(() => {});
    // rm acts on the entry, so a link swapped in for the temporary file is removed, not its target.
    if (made) await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  await syncFolder(dir);
  return id;
}

/**
 * Sync the folder `dir`, so a renamed name outlasts a power cut along with its content.
 * Best effort: some filesystems refuse to sync a folder, and the file is whole either way.
 */
async function syncFolder(dir: string): Promise<void> {
  const folder = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY).catch(() => null);
  if (!folder) return;
  try {
    await folder.sync();
  } catch { /* see above */ } finally {
    await folder.close().catch(() => {});
  }
}

/**
 * Give the file behind `handle` the owner of `owner` (the file it replaces, or for a new
 * file the stack folder), when it differs.
 *
 * Compared with the new file, not with this process's ids: a folder with the setgid bit
 * gives new files its group. Only root may give a file away, and a user only to a group
 * they are in. When `required` (a file that is replaced), an owner that cannot be kept is an
 * error rather than a silent change of owner; otherwise (a new file) it stays the writer's:
 * nobody's file changes hands, and a writer able to create files there has rights in that
 * folder anyway.
 */
async function giveOwner(handle: FileHandle, owner: Stats, name: string, required: boolean): Promise<void> {
  const made = await handle.stat();
  if (made.uid === owner.uid && made.gid === owner.gid) return;
  try {
    await handle.chown(owner.uid, owner.gid);
  } catch (err) {
    if (errnoOf(err) !== "EPERM") throw err;
    if (!required) return;
    throw new EnvFileError(
      `${name} belongs to ${owner.uid}:${owner.gid}, and anpan-os (writing as ${made.uid}:${made.gid}) cannot keep that owner on the saved file; it was not saved`,
      422,
    );
  }
}

/**
 * Remove the env file `name` from `dir` if it is still the file `id` (see {@link FileId}): a
 * deploy's rollback of a file it created. A name that holds nothing is already as it was.
 * Anything else at the name (another file that took it since, a link, a folder) is not the
 * deploy's to remove, and is refused and left as it is. The look and the removal are two
 * steps by name: there is no removal by handle.
 */
export async function removeEnvFile(dir: string, name: string, id: FileId): Promise<void> {
  assertEnvFileName(name);
  const target = join(dir, name);
  const now = await lstat(target, { bigint: true }).catch((err: unknown) => {
    if (errnoOf(err) === "ENOENT") return null;
    throw err;
  });
  if (!now) return;
  if (!now.isFile() || idOf(now) !== id) {
    throw new EnvFileError(`${name} is no longer the file this deploy made; it was left as it is`, 422);
  }
  await unlink(target).catch((err: unknown) => {
    if (errnoOf(err) !== "ENOENT") throw err;
  });
}

/** A stack folder's env files: those on disk, and those its compose file names. */
export interface EnvFileListing {
  /** Regular files in the folder with an env file name, `.env` first. Links are left out. */
  files: string[];
  /**
   * Names the compose file's `env_file:` entries give, with the services naming each, that
   * are plain names in the stack folder; each may or may not exist yet.
   */
  referenced: { name: string; services: string[] }[];
}

/** The env files of the stack folder `dir`, or null when the folder does not exist. */
export async function listEnvFiles(dir: string): Promise<EnvFileListing | null> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (errnoOf(err) === "ENOENT" || errnoOf(err) === "ENOTDIR") return null;
    throw err;
  }
  // isFile() is false for a link (readdir reports the entry, as lstat would), so a link
  // named like an env file is not offered: reading or saving it would be refused anyway.
  // A save's temporary file does not end in .env, so it is never offered either.
  const files = sortEnvFiles(entries.filter(e => e.isFile() && isEnvFileName(e.name)).map(e => e.name));

  let refs = new Map<string, string[]>();
  try {
    refs = envFileRefs(parse(await Bun.file(join(dir, COMPOSE_FILE)).text()));
  } catch { /* no compose file, or one that does not parse: nothing it names */ }
  const referenced = sortEnvFiles(refs.keys()).map(name => ({ name, services: refs.get(name) ?? [] }));
  return { files, referenced };
}
