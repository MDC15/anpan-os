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
 * - opens with O_NOFOLLOW, so a link swapped in after a check is still not followed, and
 *   writes only into a regular file with no other hard link, or one it created itself.
 *
 * Env files hold secrets, so a save writes the file in place, keeping its owner, mode and
 * ACLs, and a new one is 0600, owned by the stack folder's owner.
 *
 * A write in place that stops part way (its worker killed, the machine gone) leaves new bytes
 * over the start of the old. So before it touches the file, a write keeps what the file held
 * in a hidden backup beside it ({@link envBackupName}), made by the writer under its own
 * rights, and removes it once done; {@link recoverEnvFile} puts a backup that is still there
 * back. Nothing of the old content ever leaves the folder or the writer.
 *
 * Writes and removals in a folder that belongs to another user run in a file worker as that
 * user (see file-worker/as-owner), so the kernel holds them to that user's rights. These
 * functions are what the worker, and the server in a folder of root's, run.
 */
import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, rm, stat, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { COMPOSE_FILE } from "./compose-cmd";
import { envFileRefs, isEnvFileName, sortEnvFiles } from "../constants/env-file";

/** Mode of an env file anpan-os creates: owner only, as it may hold passwords. */
const NEW_FILE_MODE = 0o600;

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
 * The env file `name` in `dir`, or null when there is none.
 *
 * Opened with O_NOFOLLOW: a link fails to open (ELOOP; EMLINK on the BSDs) rather than
 * being read through, even one swapped in a moment ago. O_NONBLOCK keeps a FIFO by that
 * name from hanging the request; it is refused by the regular-file check that follows.
 */
export async function readEnvFile(dir: string, name: string): Promise<string | null> {
  const bytes = await readEnvFileBytes(dir, name);
  return bytes === null ? null : bytes.toString("utf8");
}

/** {@link readEnvFile}, as the bytes on disk: for comparing with what was written. */
export async function readEnvFileBytes(dir: string, name: string, maxBytes?: number): Promise<Buffer | null> {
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
    const info = await handle.stat();
    if (!info.isFile()) throw notRegular(name);
    // A read-back only needs what was written: a file grown beyond it (by its owner, who
    // controls the worker) is refused by its size, before anything is loaded.
    if (maxBytes !== undefined && info.size > maxBytes) throw new Error(`${name} is larger than what was written to it`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** What {@link writeEnvFile} is asked to do beyond the write itself. */
export interface EnvWriteOptions {
  /**
   * Leave the backup of what the file held in place after a successful write, for a deploy
   * to roll back with {@link recoverEnvFile} or drop once it has succeeded. A plain save
   * removes it as soon as the write is done.
   */
  keepBackup?: boolean;
}

/**
 * Write `content` to the env file `name` in `dir`, which must exist.
 *
 * An existing file is written in place, through a handle opened with O_NOFOLLOW on what
 * must be a regular file with no other hard link. The file stays the same file, so its
 * owner, mode, ACLs and other extended attributes all stay as they were; a save used to
 * write a new file and rename it over, which kept owner and mode by hand and lost the rest.
 * O_NOFOLLOW refuses a link even one swapped in a moment ago, and a second hard link,
 * which a link to a file elsewhere would be, is refused: writing through it would change
 * that other file. The new content is written over the old and the file cut to its length,
 * then synced; should that fail midway, the old content is put back.
 *
 * A new file is created with O_CREAT|O_EXCL|O_NOFOLLOW, which fails on anything already at
 * that name, a link included, so the handle is on a file this call made. It is 0600, and
 * given to the stack folder's owner where this process may do that (see giveOwner).
 *
 * Before the file is touched, what it held (or that there was none) is kept in its backup
 * beside it (see makeBackup), so a write that cannot finish, or put the old content back
 * itself, can still be undone by {@link recoverEnvFile}. A backup already there is left from
 * a write that was never acknowledged, and is recovered first.
 *
 * In a folder of another user's this runs in a file worker as that user (see
 * file-worker/as-owner), so whatever a trick in the folder could make it do, its author
 * could have done.
 */
export async function writeEnvFile(dir: string, name: string, content: string, options: EnvWriteOptions = {}): Promise<void> {
  assertEnvFileName(name);
  const keep = options.keepBackup ?? false;
  await recoverEnvFile(dir, name);
  const target = join(dir, name);
  const bytes = Buffer.from(content, "utf8");
  // A name that is created or removed between the two opens below is tried again, a few
  // times; a folder where that keeps happening is someone's doing, and the save gives up.
  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = await openExisting(target, name);
    if (existing) return replaceInPlace(existing, dir, name, bytes, keep);
    // Recorded before the file exists, so a write stopped after creating it removes it again.
    const backup = await makeBackup(dir, name, null);
    let created: FileHandle | null;
    try {
      created = await createNew(dir, target, name);
    } catch (err) {
      await dropBackup(backup).catch(() => {});
      throw err;
    }
    if (created) return fillNew(created, target, bytes, backup, keep);
    await dropBackup(backup);
  }
  throw new EnvFileError(`${name} kept changing while it was saved; it was not saved`, 422);
}

/** The hidden file in which a write keeps what the env file `name` held until it is done. */
export function envBackupName(name: string): string {
  // Not ending in .env, so it is never listed, read or written as an env file itself.
  return `.${name}.anpan-backup`;
}

/**
 * First line of a backup: this tag, then `present <length>` with the old bytes after it, or
 * `absent 0` for a file that did not exist. The length tells a whole backup from one cut
 * short while it was made, which is safe to drop: the env file is not touched until its
 * backup is whole and synced.
 */
const BACKUP_TAG = "anpan-env-backup/1";

/** A backup this call made, still open, so it is removed only while it is still the same file. */
interface Backup {
  path: string;
  handle: FileHandle;
}

/**
 * Make the backup of the env file `name` in `dir`: `before`, its bytes, or null when there
 * is no such file yet. O_CREAT|O_EXCL|O_NOFOLLOW, so it is a regular file this call made,
 * never anything already at that name; 0600 and the writer's own, whoever the env file's
 * owner is. Written whole, synced, and its folder entry synced, before it is returned.
 */
async function makeBackup(dir: string, name: string, before: Buffer | null): Promise<Backup> {
  const backupName = envBackupName(name);
  const path = join(dir, backupName);
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | SAFE_OPEN, NEW_FILE_MODE);
  } catch (err) {
    const code = errnoOf(err);
    if (code === "EEXIST") throw new EnvFileError(`${backupName} appeared beside ${name} while it was saved; it was not saved`, 422);
    if (code === "EACCES" || code === "EPERM") {
      throw new EnvFileError(
        `${name} cannot be written: anpan-os keeps its previous content beside it while it writes, and may not create ${backupName} in this folder`,
        422, { cause: err },
      );
    }
    throw err;
  }
  const backup = { path, handle };
  try {
    await handle.chmod(NEW_FILE_MODE);
    const header = Buffer.from(`${BACKUP_TAG} ${before === null ? "absent 0" : `present ${before.length}`}\n`, "latin1");
    const bytes = before === null ? header : Buffer.concat([header, before]);
    for (let done = 0; done < bytes.length;) {
      const { bytesWritten } = await handle.write(bytes, done, bytes.length - done, done);
      done += bytesWritten;
    }
    await handle.sync();
    await syncFolder(dir);
    return backup;
  } catch (err) {
    await dropBackup(backup).catch(() => {});
    throw err;
  }
}

/** Remove a backup this call made, if it is still the file it made, and close it. */
async function dropBackup(backup: Backup): Promise<void> {
  try {
    await removeIfOurs(backup.path, backup.handle);
  } finally {
    await backup.handle.close().catch(() => {});
  }
}

/**
 * Sync the folder `dir`, so a backup's name outlasts a power cut along with its content.
 * Best effort: some filesystems refuse to sync a folder, and the backup is there for the
 * far likelier case of a writer killed with the machine still up.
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

/** A backup's content: the bytes the env file held (null: it did not exist), or null when it was never finished. */
function parseBackup(bytes: Buffer): { before: Buffer | null } | null {
  const end = bytes.indexOf(0x0a);
  if (end < 0 || end > 64) return null;
  const [tag, kind, length, ...rest] = bytes.subarray(0, end).toString("latin1").split(" ");
  if (tag !== BACKUP_TAG || rest.length > 0 || length === undefined || !/^\d+$/.test(length)) return null;
  const body = bytes.subarray(end + 1);
  if (body.length !== Number(length)) return null;
  if (kind === "absent") return body.length === 0 ? { before: null } : null;
  return kind === "present" ? { before: body } : null;
}

/** What {@link recoverEnvFile} found and did. */
export type Recovery = "none" | "restored" | "removed" | "discarded";

/**
 * Undo an unfinished write of the env file `name` in `dir` from the backup it kept beside
 * it: put back the bytes it held, in place, or remove the file it was creating. Then remove
 * the backup. Nothing to do when there is no backup. With `discard`, the backup is removed
 * without being used: a deploy that kept it has succeeded.
 *
 * Every byte is read and written by this process with its own rights (the folder owner's,
 * in a worker), so a backup tells nobody anything its reader could not read already. The
 * backup must be what a write made: a regular file with no other hard link, owned by this
 * process's user. Anything else at that name is refused, never read or followed. A backup
 * cut short while it was made is dropped: the file was not touched yet.
 *
 * Safe to repeat: stopped part way, the backup is still there for the next attempt.
 */
export async function recoverEnvFile(dir: string, name: string, options: { discard?: boolean } = {}): Promise<Recovery> {
  assertEnvFileName(name);
  const backupName = envBackupName(name);
  const path = join(dir, backupName);
  const stray = (why = "is not a backup anpan-os made") => new EnvFileError(
    `${backupName} beside ${name} ${why}; it was left alone, and nothing was written. Remove it to change ${name}`,
    422,
  );
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | SAFE_OPEN);
  } catch (err) {
    const code = errnoOf(err);
    if (code === "ENOENT") return "none";
    if (code === "ELOOP" || code === "EMLINK" || code === "EISDIR" || code === "ENXIO") throw stray();
    if (code === "EACCES" || code === "EPERM") throw stray("cannot be read (permission denied)");
    throw err;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink > 1 || info.uid !== process.geteuid?.()) throw stray();
    const backup = parseBackup(await handle.readFile());
    let outcome: Recovery = "discarded";
    if (backup && !options.discard) {
      if (backup.before === null) {
        // rm acts on the entry itself: whatever is at the name now is removed, not followed.
        await rm(join(dir, name), { force: true });
        outcome = "removed";
      } else {
        await restoreBytes(dir, name, backup.before);
        outcome = "restored";
      }
    }
    await removeIfOurs(path, handle);
    return outcome;
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Make `bytes` the content of the env file `name` in `dir` again, in place, or as a new file if it is gone. */
async function restoreBytes(dir: string, name: string, bytes: Buffer): Promise<void> {
  const target = join(dir, name);
  const existing = await openExisting(target, name);
  if (existing) {
    try {
      await assertWritableInPlace(existing, name);
      await writeAll(existing, bytes);
    } finally {
      await existing.close();
    }
    return;
  }
  const created = await createNew(dir, target, name);
  if (!created) throw new EnvFileError(`${name} kept changing while it was put back; it was not`, 422);
  try {
    await writeAll(created, bytes);
  } catch (err) {
    await removeIfOurs(target, created).catch(() => {});
    throw err;
  } finally {
    await created.close().catch(() => {});
  }
}

/** Opening flags shared by both ways of writing: no link followed, no FIFO waited on, no tty taken. */
const SAFE_OPEN = constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY;

/** A refusal for want of permission, saying so in a person's words. */
function permissionDenied(name: string, err: unknown): EnvFileError {
  return new EnvFileError(`${name} cannot be written: permission denied`, 422, { cause: err });
}

/** The existing env file at `target`, opened to read and write, or null when there is none. */
async function openExisting(target: string, name: string): Promise<FileHandle | null> {
  // A look first, so a link or a special file is refused without being opened at all.
  const current = await lstat(target).catch((err: unknown) => {
    if (errnoOf(err) === "ENOENT") return null;
    throw err;
  });
  if (!current) return null;
  if (!current.isFile()) throw notRegular(name);
  try {
    return await open(target, constants.O_RDWR | SAFE_OPEN);
  } catch (err) {
    const code = errnoOf(err);
    if (code === "ENOENT") return null;
    if (code === "ELOOP" || code === "EMLINK" || code === "EISDIR" || code === "ENXIO") throw notRegular(name);
    if (code === "EACCES" || code === "EPERM") throw permissionDenied(name, err);
    throw err;
  }
}

/** Throw unless the file open as `handle` is a regular file with no other hard link. */
async function assertWritableInPlace(handle: FileHandle, name: string): Promise<void> {
  const info = await handle.stat();
  if (!info.isFile()) throw notRegular(name);
  if (info.nlink > 1) {
    throw new EnvFileError(`${name} has other hard links; anpan-os does not change another file through one, so it was not saved`, 422);
  }
}

/**
 * Write `bytes` over the file open as `handle`, which is closed after, keeping what it held
 * in its backup until done (see writeEnvFile).
 */
async function replaceInPlace(handle: FileHandle, dir: string, name: string, bytes: Buffer, keep: boolean): Promise<void> {
  try {
    await assertWritableInPlace(handle, name);
    const before = await handle.readFile();
    const backup = await makeBackup(dir, name, before);
    try {
      await writeAll(handle, bytes);
    } catch (err) {
      // Put back here when possible. When not, the backup stays, for recoverEnvFile.
      const putBack = await writeAll(handle, before).then(() => true, () => false);
      if (putBack) await dropBackup(backup).catch(() => {});
      else await backup.handle.close().catch(() => {});
      throw err;
    }
    if (keep) await backup.handle.close().catch(() => {});
    else await dropBackup(backup);
  } finally {
    await handle.close();
  }
}

/** Make `bytes` the whole content of the file open as `handle`, and sync it. */
async function writeAll(handle: FileHandle, bytes: Buffer): Promise<void> {
  for (let done = 0; done < bytes.length;) {
    const { bytesWritten } = await handle.write(bytes, done, bytes.length - done, done);
    done += bytesWritten;
  }
  await handle.truncate(bytes.length);
  await handle.sync();
}

/** Create the env file `target` as a new 0600 file; null when something took the name first. */
async function createNew(dir: string, target: string, name: string): Promise<FileHandle | null> {
  // A new file's owner comes from the folder. stat, not lstat: `dir` is the stack folder
  // anpan-os itself resolved, and only its owner's ids are read from it.
  const folder = await stat(dir);
  let handle: FileHandle;
  try {
    handle = await open(target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | SAFE_OPEN, NEW_FILE_MODE);
  } catch (err) {
    const code = errnoOf(err);
    if (code === "EEXIST") return null;
    if (code === "EACCES" || code === "EPERM") throw permissionDenied(name, err);
    throw err;
  }
  try {
    // Owner, then mode: still 0600 when its group changes, so the file is never open to a
    // group it was not meant for, and a chown may clear mode bits. The mode given to open is
    // masked by the umask; this sets it exactly.
    await giveOwner(handle, folder);
    await handle.chmod(NEW_FILE_MODE);
    return handle;
  } catch (err) {
    await removeIfOurs(target, handle);
    await handle.close().catch(() => {});
    throw err;
  }
}

/**
 * Fill the new file open as `handle` with `bytes`; on failure, remove it again. `backup`
 * records that it did not exist, and goes with it (or stays, when `keep`).
 */
async function fillNew(handle: FileHandle, target: string, bytes: Buffer, backup: Backup, keep: boolean): Promise<void> {
  try {
    await writeAll(handle, bytes);
  } catch (err) {
    // Removed here when possible. When not, the backup stays, for recoverEnvFile.
    const removed = await removeIfOurs(target, handle).then(() => true, () => false);
    if (removed) await dropBackup(backup).catch(() => {});
    else await backup.handle.close().catch(() => {});
    throw err;
  } finally {
    await handle.close().catch(() => {});
  }
  if (keep) await backup.handle.close().catch(() => {});
  else await dropBackup(backup);
}

/**
 * Remove `target` if it is still the file open as `handle`. Once the handle is closed its
 * stat is gone, so this is called with it open, or after a failed close, when it may no
 * longer answer: then nothing is removed.
 */
async function removeIfOurs(target: string, handle: FileHandle): Promise<void> {
  const mine = await handle.stat().catch(() => null);
  const now = await lstat(target).catch(() => null);
  if (mine && now && mine.dev === now.dev && mine.ino === now.ino) await rm(target, { force: true });
}

/**
 * Give the new file behind `handle` the owner of the stack folder `folder`, when it differs.
 *
 * Compared with the new file, not with this process's ids: a folder with the setgid bit
 * gives new files its group. Only root may give a file away, and a user only to a group
 * they are in; when this process may not, the file stays the writer's. Nobody's file
 * changes hands that way, and a writer able to create files there has rights in that
 * folder anyway.
 */
async function giveOwner(handle: FileHandle, folder: Stats): Promise<void> {
  const made = await handle.stat();
  if (made.uid === folder.uid && made.gid === folder.gid) return;
  try {
    await handle.chown(folder.uid, folder.gid);
  } catch (err) {
    if (errnoOf(err) !== "EPERM") throw err;
  }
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
  const files = sortEnvFiles(entries.filter(e => e.isFile() && isEnvFileName(e.name)).map(e => e.name));

  let refs = new Map<string, string[]>();
  try {
    refs = envFileRefs(parse(await Bun.file(join(dir, COMPOSE_FILE)).text()));
  } catch { /* no compose file, or one that does not parse: nothing it names */ }
  const referenced = sortEnvFiles(refs.keys()).map(name => ({ name, services: refs.get(name) ?? [] }));
  return { files, referenced };
}
