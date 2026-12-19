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
 */
import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { COMPOSE_FILE } from "./compose-cmd";
import { envFileRefs, isEnvFileName, sortEnvFiles } from "../constants/env-file";

/** Mode of an env file anpan-os creates: owner only, as it may hold passwords. */
const NEW_FILE_MODE = 0o600;

/** A refusal with the status a route should answer with. */
export class EnvFileError extends Error {
  constructor(message: string, readonly status: 404 | 422) {
    super(message);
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
    if (!(await handle.stat()).isFile()) throw notRegular(name);
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * Write `content` to the env file `name` in `dir`, which must exist.
 *
 * Written to a temporary file in the same folder and renamed over the target: the rename
 * replaces the directory entry, so a link put there after the check below is replaced, not
 * written through, and a reader never sees half a file. An existing file's mode and owner
 * are carried over; without them a save by root would leave the user's 0600 file owned by
 * root, unreadable to the person who made it. A new file is 0600 and owned by whoever
 * owns the stack folder, for the same reason: created by root as root's, the user whose
 * folder it is could not read it from their own shell.
 *
 * The temporary file is created, given its owner and mode, and written all through one open
 * handle (fchown, fchmod), never by its path. Whoever can write to the stack folder can
 * swap the temporary entry for a link once it exists; a chmod or chown by path would then
 * change the link's target, any file on the host, with root's rights. The rename that
 * follows can still move such a link into place, which grants nothing: that writer could
 * have put the link there itself.
 *
 * When an existing file's owner cannot be carried over (anpan-os not running as root, and
 * the file someone else's), the save is refused: going ahead would hand the file to
 * anpan-os's user. A new file that cannot be given the folder's owner stays the writer's:
 * nobody's file changes hands, and a writer able to create files there has rights in that
 * folder anyway.
 */
export async function writeEnvFile(dir: string, name: string, content: string): Promise<void> {
  assertEnvFileName(name);
  const target = join(dir, name);
  const current = await lstat(target).catch((err: unknown) => {
    if (errnoOf(err) === "ENOENT") return null;
    throw err;
  });
  if (current && !current.isFile()) throw notRegular(name);
  // A new file's owner comes from the folder. stat, not lstat: `dir` is the stack folder
  // anpan-os itself resolved, and only its owner's ids are read from it.
  const owner = current ?? await stat(dir);

  // Starts with a dot and does not end in .env, so a listing never offers it as a file.
  const tmp = join(dir, `.${name}.${crypto.randomUUID()}.tmp`);
  let handle: FileHandle | undefined;
  try {
    // O_CREAT|O_EXCL fails on anything already at that name, a link included, so the
    // handle is on a file this call made. O_NOFOLLOW says the same for systems that would
    // otherwise follow a dangling link with O_EXCL.
    handle = await open(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, NEW_FILE_MODE);
    // Owner, then mode, then contents. Still 0600 when its group changes, the file is never
    // open to a group it was not meant for, as it would be given the old mode first; and
    // the contents go in only once both are final. chown before chmod also because a chown
    // may clear mode bits.
    await giveOwner(handle, owner, name, current !== null);
    // The mode given to open is masked by the umask; this sets it exactly.
    await handle.chmod(current ? current.mode & 0o777 : NEW_FILE_MODE);
    await handle.writeFile(content, "utf8");
    await handle.close();
    handle = undefined;
    await rename(tmp, target);
  } catch (err) {
    await handle?.close().catch(() => {});
    // rm acts on the entry, so a link swapped in for the temporary file is removed, not its target.
    await rm(tmp, { force: true });
    throw err;
  }
}

/**
 * Give the file behind `handle` the owner of `owner` (the file it replaces, or for a new
 * file the stack folder), when it differs.
 *
 * Compared with the new file, not with this process's ids: a folder with the setgid bit
 * gives new files its group. Only root may give a file away. Run as anyone else, a
 * replaced file of another user or group cannot be kept theirs, and when `required` that
 * is an error rather than a silent change of owner; otherwise the file stays the writer's.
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
      `${name} belongs to ${owner.uid}:${owner.gid}, and anpan-os (running as ${made.uid}:${made.gid}) cannot keep that owner on the saved file; it was not saved`,
      422,
    );
  }
}

/**
 * Remove the env file `name` from `dir`, if there is one. rm acts on the entry itself, so
 * a link is removed, not its target. For undoing a deploy that created the file.
 */
export async function removeEnvFile(dir: string, name: string): Promise<void> {
  assertEnvFileName(name);
  await rm(join(dir, name), { force: true });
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
