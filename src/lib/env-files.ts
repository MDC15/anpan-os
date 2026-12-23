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
 * over the start of the old. So before it touches the file, a write keeps both what the file
 * held and what it is about to hold in a hidden sidecar beside it ({@link envBackupName}),
 * made by the writer under its own rights. The writer never removes it: whoever asked for the
 * write does, once the write is verified (or {@link recoverEnvFile} puts the old content back).
 * The sidecar says what the file was, what it should become, and so what state it is in
 * ({@link classifyEnvBackup}). Nothing of it ever leaves the folder or the writer.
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

/**
 * {@link readEnvFile}, as the bytes on disk: for comparing with what was written. With
 * `maxBytes`, a file that holds more is refused, and at most `maxBytes + 1` bytes are ever
 * read from it.
 */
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
    if (maxBytes === undefined) return await handle.readFile();
    const bytes = await readBounded(handle, maxBytes);
    if (bytes === null) throw new Error(`${name} is larger than the ${maxBytes} bytes asked for`);
    return bytes;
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
 * Write `content` to the env file `name` in `dir`, which must exist.
 *
 * An existing file is written in place, through a handle opened with O_NOFOLLOW on what
 * must be a regular file with no other hard link. The file stays the same file, so its
 * owner, mode, ACLs and other extended attributes all stay as they were; a save used to
 * write a new file and rename it over, which kept owner and mode by hand and lost the rest.
 * O_NOFOLLOW refuses a link even one swapped in a moment ago, and a second hard link,
 * which a link to a file elsewhere would be, is refused: writing through it would change
 * that other file. The new content is written over the old and the file cut to its length,
 * then synced.
 *
 * A new file is created with O_CREAT|O_EXCL|O_NOFOLLOW, which fails on anything already at
 * that name, a link included, so the handle is on a file this call made. It is 0600, and
 * given to the stack folder's owner where this process may do that (see giveOwner).
 *
 * Before the file is touched, what it held (or that there was none) and what it is to hold
 * are kept in its sidecar beside it (see makeBackup). The sidecar is always left: a write
 * that fails part way does not try to undo itself (its own failed undo would leave the file
 * in a state nothing could tell from a hand edit), and one that succeeds is not yet known to
 * have, until its caller has checked it. The caller removes the sidecar once it has
 * ({@link recoverEnvFile} with `discard`), or puts the old content back with `force`. One
 * already there is from a write whose caller never got to either, and is settled first.
 *
 * In a folder of another user's this runs in a file worker as that user (see
 * file-worker/as-owner), so whatever a trick in the folder could make it do, its author
 * could have done.
 */
export async function writeEnvFile(dir: string, name: string, content: string): Promise<void> {
  assertEnvFileName(name);
  await recoverEnvFile(dir, name);
  const target = join(dir, name);
  const bytes = Buffer.from(content, "utf8");
  // A name that is created or removed between the two opens below is tried again, a few
  // times; a folder where that keeps happening is someone's doing, and the save gives up.
  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = await openExisting(target, name);
    if (existing) return replaceInPlace(existing, dir, name, bytes);
    // Recorded before the file exists, so a write stopped after creating it can remove it again.
    const backup = await makeBackup(dir, name, null, bytes, null);
    let created: FileHandle | null;
    try {
      created = await createNew(dir, target, name);
    } catch (err) {
      // Nothing was written. Dropped unless the new file may still be there: then the sidecar
      // is what removes it.
      const left = await lstat(target).then(() => true, (e: unknown) => errnoOf(e) !== "ENOENT");
      if (left) await backup.handle.close().catch(() => {});
      else await dropBackup(backup).catch(() => {});
      throw err;
    }
    if (created) return fillNew(created, bytes, backup);
    await dropBackup(backup);
  }
  throw new EnvFileError(`${name} kept changing while it was saved; it was not saved`, 422);
}

/** The hidden file in which a write keeps what the env file `name` held, and will hold, until it is checked. */
export function envBackupName(name: string): string {
  // Not ending in .env, so it is never listed, read or written as an env file itself.
  return `.${name}.anpan-backup`;
}

/**
 * First line of a sidecar: this tag, then `present <old length> <new length> <file>`, with the
 * old bytes and then the new after it; or `absent 0 <new length> <file>` and the new bytes,
 * for a file that did not exist. The lengths tell a whole sidecar from one cut short while it
 * was made, which is safe to drop: the env file is not touched until its sidecar is whole and
 * synced.
 *
 * `<file>` is the identity of the file the write changed (see {@link FileId}), so that the
 * old bytes are never put into another file that has taken the name since. A file the write
 * creates has none yet when its sidecar is made (the sidecar comes first, so that the file can
 * be removed again); it is zeros, filled in once the file exists, and zeros mean "not known".
 * A sidecar without the field, as the first builds of this version wrote, is read as not known.
 */
const BACKUP_TAG = "anpan-env-backup/2";

/**
 * The tag of the first version of a sidecar (`present <old length>` then the old bytes, or
 * `absent 0`), which an upgrade can leave beside a partly written file. It does not say
 * what the write was to put there, so it is never judged by the file's state: it is read
 * for the old bytes and put back.
 */
const BACKUP_TAG_V1 = "anpan-env-backup/1";

/**
 * A sidecar's kind once putting its old bytes back has begun: the first letter capitalised
 * (`Present`, `Absent`). One byte, so the note is a single write that is done or not done,
 * never a half-written word. From then on the file may hold a mixture of old and new that no
 * state of an ordinary write explains, so the sidecar is finished by putting the old bytes
 * back, not by judging the file.
 */
const RESTORING_KIND = { present: "Present", absent: "Absent" } as const;

/**
 * What the first letter of a sidecar's kind word becomes once the sidecar is done with: its
 * save was checked and acknowledged (`-resent`, `-bsent`), or a restoration from it finished.
 * One byte in place, like the restoring note. A done sidecar is never put back and never
 * judged by the file: every reader only removes it. So a save is acknowledged only once its
 * sidecar is marked done or gone, and one that then cannot be removed is harmless; neither a
 * later settle nor a forced recovery of another save can replay it over what came after.
 * Builds that do not know the mark read the word as no kind at all, a sidecar that is not a
 * whole one, and drop it without touching the file: the same thing.
 */
const DONE_MARK = "-";

/** The kind words a sidecar's header may hold, and what each says. */
const KINDS: Record<string, { existed: boolean; state: "written" | "restoring" | "done" }> = {
  present: { existed: true, state: "written" },
  [RESTORING_KIND.present]: { existed: true, state: "restoring" },
  [`${DONE_MARK}resent`]: { existed: true, state: "done" },
  absent: { existed: false, state: "written" },
  [RESTORING_KIND.absent]: { existed: false, state: "restoring" },
  [`${DONE_MARK}bsent`]: { existed: false, state: "done" },
};

/** Where in a sidecar the first letter of its kind word is: after the tag (both versions' are as long) and a space. */
const KIND_OFFSET = BACKUP_TAG.length + 1;

/**
 * A digest of an env file's new content, by which a forced recovery is bound to the write that
 * asked for it (see {@link RecoverOptions.next}). SHA-256, as hex.
 */
export function envContentDigest(content: string | Buffer): string {
  return new Bun.CryptoHasher("sha256").update(content).digest("hex");
}

/** A sidecar this call made, still open, so it is removed only while it is still the same file. */
interface Backup {
  path: string;
  handle: FileHandle;
  /** Where in the sidecar the identity of the env file is written. */
  idOffset: number;
}

/**
 * Which file an env file name led to, as the filesystem tells files apart: the device and the
 * inode. A write in place keeps both; a file that replaces another (renamed over it, or
 * removed and made again) has others. Bigints, as an inode may not fit a double.
 */
interface FileId {
  dev: bigint;
  ino: bigint;
}

/** The width of each half of an identity in a sidecar: enough for any 64-bit number. */
const ID_DIGITS = 20;

/** An identity as the sidecar holds it, fixed in width so it can be filled in later; zeros when not known. */
function idToken(id: FileId | null): string {
  return `${(id?.dev ?? 0n).toString().padStart(ID_DIGITS, "0")}:${(id?.ino ?? 0n).toString().padStart(ID_DIGITS, "0")}`;
}

/** An identity read back: null when not known (zeros), undefined when it is not one. */
function parseIdToken(token: string): FileId | null | undefined {
  const match = /^(\d{20}):(\d{20})$/.exec(token);
  if (!match) return undefined;
  const id = { dev: BigInt(match[1]!), ino: BigInt(match[2]!) };
  return id.ino === 0n ? null : id;
}

/** The identity of the file open as `handle`. */
async function fileIdOf(handle: FileHandle): Promise<FileId> {
  const info = await handle.stat({ bigint: true });
  return { dev: BigInt(info.dev), ino: BigInt(info.ino) };
}

/** Whether both are known and they are different files. */
function replaced(recorded: FileId | null, now: FileId | null): boolean {
  return recorded !== null && now !== null && (recorded.dev !== now.dev || recorded.ino !== now.ino);
}

/**
 * Make the sidecar of the env file `name` in `dir`: `before`, its bytes (null when there
 * is no such file yet), `next`, what the write is about to make it, and `id`, the file it
 * changes (null when it does not exist yet; see {@link recordCreated}). O_CREAT|O_EXCL|
 * O_NOFOLLOW, so it is a regular file this call made, never anything already at that name;
 * 0600 and the writer's own, whoever the env file's owner is. Written whole, synced, and its
 * folder entry synced, before it is returned.
 */
async function makeBackup(dir: string, name: string, before: Buffer | null, next: Buffer, id: FileId | null): Promise<Backup> {
  const backupName = envBackupName(name);
  const path = join(dir, backupName);
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | SAFE_OPEN, NEW_FILE_MODE);
  } catch (err) {
    const code = errnoOf(err);
    if (code === "EEXIST") {
      throw new EnvFileError(`${backupName} is beside ${name} (it could not be removed, or appeared while it was saved); ${name} was not saved. Remove ${backupName}`, 422);
    }
    if (code === "EACCES" || code === "EPERM") {
      throw new EnvFileError(
        `${name} cannot be written: anpan-os keeps its previous content beside it while it writes, and may not create ${backupName} in this folder`,
        422, { cause: err },
      );
    }
    throw err;
  }
  try {
    await handle.chmod(NEW_FILE_MODE);
    const header = Buffer.from(`${BACKUP_TAG} ${before === null ? "absent 0" : `present ${before.length}`} ${next.length} ${idToken(id)}\n`, "latin1");
    const backup: Backup = { path, handle, idOffset: header.length - 1 - (2 * ID_DIGITS + 1) };
    const bytes = Buffer.concat(before === null ? [header, next] : [header, before, next]);
    for (let done = 0; done < bytes.length;) {
      const { bytesWritten } = await handle.write(bytes, done, bytes.length - done, done);
      done += bytesWritten;
    }
    await handle.sync();
    await syncFolder(dir);
    return backup;
  } catch (err) {
    await dropBackup({ path, handle, idOffset: 0 }).catch(() => {});
    throw err;
  }
}

/**
 * Note in the sidecar of a write that is creating a file which file it made, now that it
 * exists. Fixed in width, so one write in place, synced. A failure fails the write, and the
 * file just made is left to its sidecar like any other write that stops part way.
 */
async function recordCreated(backup: Backup, created: FileHandle): Promise<void> {
  await writeId(backup.handle, backup.idOffset, await fileIdOf(created));
}

/** Write `id` (null: not known, zeros) into the sidecar open as `handle` at `offset`, in place, and sync it. */
async function writeId(handle: FileHandle, offset: number, id: FileId | null): Promise<void> {
  const token = Buffer.from(idToken(id), "latin1");
  const { bytesWritten } = await handle.write(token, 0, token.length, offset);
  if (bytesWritten !== token.length) throw new Error("the sidecar took only part of the file's identity");
  await handle.sync();
}

/**
 * Remove a sidecar this call made, if it is still the file it made, and close it. A sidecar
 * that cannot be removed is an error, not a removal: callers must not report it gone.
 */
async function dropBackup(backup: Backup): Promise<void> {
  try {
    await removeIfOurs(backup.path, backup.handle);
  } finally {
    await backup.handle.close().catch(() => {});
  }
}

/**
 * Sync the folder `dir`, so a sidecar's name outlasts a power cut along with its content.
 * Best effort: some filesystems refuse to sync a folder, and the sidecar is there for the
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

/**
 * What a whole sidecar holds: the bytes the env file held (null: it did not exist), what it
 * was to hold (null in a first-version sidecar, which does not say), the file the write
 * changed (null: not known), whether putting the old bytes back has begun (always, for a
 * first-version one), and whether it is done with (see DONE_MARK).
 */
interface BackupContent {
  old: Buffer | null;
  next: Buffer | null;
  id: FileId | null;
  restoring: boolean;
  done: boolean;
  /** Where in the sidecar the file's identity is written; null when it has no such field. */
  idOffset: number | null;
}

/** A sidecar's content, or null when it is not a whole one (cut short while it was made, or not one at all). */
function parseBackup(bytes: Buffer): BackupContent | null {
  const end = bytes.indexOf(0x0a);
  if (end < 0 || end > 160) return null;
  const [tag, kindWord = "", ...fields] = bytes.subarray(0, end).toString("latin1").split(" ");
  const kind = Object.hasOwn(KINDS, kindWord) ? KINDS[kindWord] : undefined;
  if (!kind) return null;
  const done = kind.state === "done";
  // Two lengths, then (in this version) the file; one length in the first version.
  const lengths = fields.slice(0, tag === BACKUP_TAG_V1 ? 1 : 2);
  if (lengths.length === 0 || !lengths.every(n => /^\d+$/.test(n))) return null;
  const body = bytes.subarray(end + 1);
  const oldN = Number(lengths[0]);
  if (tag === BACKUP_TAG_V1) {
    // The first version only ever wrote the lowercase words; it is marked done like any other.
    if (fields.length !== 1 || body.length !== oldN || kind.state === "restoring") return null;
    if (!kind.existed) return oldN === 0 ? { old: null, next: null, id: null, restoring: true, done, idOffset: null } : null;
    return { old: body, next: null, id: null, restoring: true, done, idOffset: null };
  }
  if (tag !== BACKUP_TAG || lengths.length !== 2 || fields.length > 3) return null;
  const id = fields[2] === undefined ? null : parseIdToken(fields[2]);
  if (id === undefined) return null;
  const idOffset = fields[2] === undefined ? null : end - (2 * ID_DIGITS + 1);
  const newN = Number(lengths[1]);
  if (body.length !== oldN + newN) return null;
  const restoring = kind.state === "restoring";
  if (!kind.existed) return oldN === 0 ? { old: null, next: body, id, restoring, done, idOffset } : null;
  return { old: body.subarray(0, oldN), next: body.subarray(oldN), id, restoring, done, idOffset };
}

/**
 * Note in the sidecar open as `handle` that putting the old bytes back has begun, and make
 * that durable before the file is touched. Required: without the note, a restoration stopped
 * part way leaves a mixture that the next settle reads as a hand edit, keeps, and drops the
 * only copy of the old bytes for. So a sidecar that cannot be written (it is read-only to its
 * owner, say) refuses the restoration, with the file and the sidecar as they were. A sidecar
 * of the first version has no such word: it is always put back, so there is nothing to note.
 *
 * Written again when the sidecar already says so (a restoration being resumed): that note may
 * be in the page cache only, from an attempt whose sync failed, and a second sync after a
 * failed one need not write what the first did not. Writing the byte makes it dirty again, so
 * the sync that follows covers it; and a sidecar that cannot be written still refuses.
 */
async function markRestoring(handle: FileHandle, backup: BackupContent, name: string): Promise<void> {
  if (backup.next === null) return;
  const letter = Buffer.from(RESTORING_KIND[backup.old === null ? "absent" : "present"].slice(0, 1), "latin1");
  try {
    const { bytesWritten } = await handle.write(letter, 0, 1, KIND_OFFSET);
    if (bytesWritten !== 1) throw new Error("the sidecar took no byte");
    await handle.sync();
  } catch (err) {
    const backupName = envBackupName(name);
    throw new EnvFileError(
      `${name} was not put back: ${backupName} cannot be written (${err instanceof Error ? err.message : String(err)}), `
      + `and it has to note there that it is being put back, so that a restoration stopped part way is finished and not taken for an edit. `
      + `${name} and ${backupName} were left as they are. Make ${backupName} writable (chmod u+w), or remove it if ${name} is as it should be`,
      422, { cause: err },
    );
  }
  backup.restoring = true;
}

/**
 * Note in the sidecar open as `handle` that it is done with (see DONE_MARK), before it is
 * removed: so that if it then cannot be removed, nothing ever acts on it again. Not a
 * restoration that would put the old bytes over a later edit, nor a settle that would take a
 * later edit for an interrupted write. One byte in place, synced, as {@link markRestoring}.
 */
async function markDone(handle: FileHandle): Promise<void> {
  const { bytesWritten } = await handle.write(Buffer.from(DONE_MARK, "latin1"), 0, 1, KIND_OFFSET);
  if (bytesWritten !== 1) throw new Error("the sidecar took no byte");
  await handle.sync();
}

/**
 * What an env file's state is, given the sidecar of the write that last touched it: the
 * bytes it held before (`old`, null when the write was creating it) and was to hold after
 * (`next`), and the file as found (`file`, null when there is none).
 *
 * - `finished`: the file is `next`; the write was done, and only its sidecar was left.
 * - `interrupted`: the file is what an in-place write that stopped part way leaves, and only
 *   that: `next`'s first bytes over the rest of `old` (so it includes "not begun" and
 *   "written, not yet cut to length"). For a created file, nothing or a start of `next`.
 * - `changed`: anything else. Someone changed the file since, and it is not this write's to
 *   undo.
 *
 * Pure, so that every state can be tried; see recoverEnvFile for what is done about each.
 */
export function classifyEnvBackup(file: Buffer | null, old: Buffer | null, next: Buffer): "finished" | "interrupted" | "changed" {
  if (file !== null && file.equals(next)) return "finished";
  if (old === null) {
    if (file === null) return "interrupted";
    return next.subarray(0, file.length).equals(file) ? "interrupted" : "changed";
  }
  if (file === null) return "changed";
  // `next` was written from the start: the file holds it as far as the two agree, and the
  // rest must be exactly what was there before.
  let agree = 0;
  const shared = Math.min(file.length, next.length);
  while (agree < shared && file[agree] === next[agree]) agree++;
  return file.subarray(agree).equals(old.subarray(agree)) ? "interrupted" : "changed";
}

/**
 * What {@link recoverEnvFile} found and did: nothing to do (`none`), the old content put back
 * or the created file removed (`restored`, `removed`), the write found finished (`finished`),
 * the file found changed since and left alone (`changed`), or the sidecar only dropped
 * (`discarded`).
 */
export type Recovery = "none" | "restored" | "removed" | "finished" | "changed" | "discarded";

/** What {@link recoverEnvFile} may be asked to do beyond settling. */
export interface RecoverOptions {
  /** Remove the sidecar without touching the file: the write it kept has been checked. */
  discard?: boolean;
  /**
   * Put the old content back whatever the file holds now (or remove the file the write
   * created), for a write that failed, or a deploy that is rolled back. Not used to settle
   * what an interrupted write left: that goes by what the file holds (see classifyEnvBackup).
   */
  force?: boolean;
  /**
   * With `force`: the {@link envContentDigest} of what the write that failed was writing. A
   * sidecar that records other new bytes was not made by that write (it is one an earlier save
   * left, which the failed write never got as far as settling), so it is settled by the file's
   * state instead of put back by force: a failed save never undoes one that came before it.
   */
  next?: string;
}

/**
 * Settle the sidecar of the env file `name` in `dir`, if there is one, and remove it.
 *
 * Without `force`, by the state the file is in (see {@link classifyEnvBackup}):
 * - finished: nothing is touched; only the sidecar goes. A redeploy that succeeded but could
 *   not remove its sidecar is not undone by it later.
 * - interrupted: the old bytes are put back in place (or the created file removed).
 * - changed: left alone, with a warning, and the sidecar goes: it describes a write that is
 *   not the file's latest.
 *
 * With `force`, the old bytes are put back whatever the file holds (bound to one write by
 * `next`). With `discard`, only the sidecar is removed. A sidecar marked done (see DONE_MARK)
 * is only removed, whatever is asked.
 *
 * Whatever was found, the sidecar is marked done before it is removed. One that then cannot be
 * removed is harmless, and is logged, not thrown; only one that could be neither marked nor
 * removed (and so might still act) is an error.
 *
 * Every byte is read and written by this process with its own rights (the folder owner's,
 * in a worker), so a sidecar tells nobody anything its reader could not read already. It
 * must be what a write made: a regular file with no other hard link, owned by this
 * process's user. Anything else at that name is refused, never read or followed. One cut
 * short while it was made is dropped: the file was not touched yet.
 *
 * Safe to repeat: stopped part way, the sidecar is still there for the next attempt.
 */
export async function recoverEnvFile(dir: string, name: string, options: RecoverOptions = {}): Promise<Recovery> {
  assertEnvFileName(name);
  const backupName = envBackupName(name);
  const path = join(dir, backupName);
  const stray = (why = "is not a backup anpan-os made") => new EnvFileError(
    `${backupName} beside ${name} ${why}; it was left alone, and nothing was written. Remove it to change ${name}`,
    422,
  );
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDWR | SAFE_OPEN).catch(async (err: unknown) => {
      // A sidecar that is read-only to its owner is still read, and removed; only the note is lost.
      if (errnoOf(err) !== "EACCES") throw err;
      return open(path, constants.O_RDONLY | SAFE_OPEN);
    });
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
    if (backup && !options.discard && !backup.done) {
      // Forced only for the write it was asked for: a sidecar recording other new bytes is an
      // earlier save's, and is settled like any other.
      const force = options.force === true
        && (options.next === undefined || (backup.next !== null && envContentDigest(backup.next) === options.next));
      outcome = force || backup.restoring
        ? await restore(dir, name, backup, handle, force)
        : await settle(dir, name, backup, handle);
    }
    // Done with, and noted so before it goes. Were the sidecar then to stay, it would otherwise
    // still describe a write: the next settle would judge a later edit by it (and might take it
    // for an interrupted write), and one still marked as being put back would put the old bytes
    // over it. One that is not whole is never acted on anyway.
    let unnoted: unknown = null;
    if (backup && !backup.done) await markDone(handle).catch((err: unknown) => { unnoted = err; });
    try {
      await removeIfOurs(path, handle);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      if (unnoted === null) {
        console.warn(`[env-files] ${backupName} is done with but could not be removed (${why}); nothing acts on it again, and it is removed when ${name} is next settled`);
        return outcome;
      }
      throw new EnvFileError(
        `${backupName} beside ${name} could neither be marked as done (${unnoted instanceof Error ? unnoted.message : String(unnoted)}) `
        + `nor removed (${why}); remove it by hand before ${name} is next changed`,
        422, { cause: err },
      );
    }
    return outcome;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Make the env file what a write found it before (or remove what it created), as long as it
 * is still the file that write changed. The sidecar is marked first, so a restoration cut
 * short is finished next time, not taken for a hand edit of the half-restored file; and not
 * at all when there is nothing to put back (the file is already what it was, or gone).
 *
 * A file another file has replaced since (see {@link FileId}) is not the write's to undo: its
 * old bytes would go into a stranger's file, possibly one its owner meant to keep or another
 * user may read. So is anything at the name that is not a regular file (a link, a FIFO): no
 * write of ours leaves one. Forced, that is refused and the sidecar kept; otherwise it is
 * `changed`, like any edit made since, and the entry is left as it is, never removed.
 */
async function restore(dir: string, name: string, backup: BackupContent, sidecar: FileHandle, force: boolean): Promise<Recovery> {
  const goal = backup.old;
  const now = await readCurrent(dir, name, goal?.length ?? 0);
  // `other` with no identity: a link or not a regular file (a regular file merely larger than
  // asked for still has its identity, and is judged by it).
  const notAFile = now.content === "other" && now.id === null;
  if (notAFile || replaced(backup.id, now.id)) {
    if (force) throw replacedError(name, notAFile);
    console.warn(`[env-files] ${name} is no longer the file an earlier save of it changed: it was left as it is`);
    return "changed";
  }
  const alreadyThere = goal === null ? now.content === null : now.content !== "other" && now.content?.equals(goal) === true;
  if (!alreadyThere) {
    await markRestoring(sidecar, backup, name);
    if (goal === null) {
      // rm acts on the entry itself, and it is a regular file of the save's (checked above).
      await rm(join(dir, name), { force: true });
    } else {
      await restoreBytes(dir, name, goal, backup, sidecar);
    }
  }
  return goal === null ? "removed" : "restored";
}

/** The refusal to put old bytes into (or remove) what is not the file the save changed. */
function replacedError(name: string, notAFile = false): EnvFileError {
  const what = notAFile ? "a link or not a regular file is at its name now" : "another file has taken its name since";
  return new EnvFileError(
    `${name} is not the file the save changed: ${what}. anpan-os did not put the old content into it, and left it as it is`,
    422,
  );
}

/** Do what the state of the env file `name` calls for, given the sidecar of its last write. */
async function settle(dir: string, name: string, backup: BackupContent, sidecar: FileHandle): Promise<Recovery> {
  const { old, next } = backup;
  if (next === null) return restore(dir, name, backup, sidecar, false);
  // The file can only be `next`, or a mixture of `next` and `old`, so nothing longer is
  // either; it is not loaded.
  const { content } = await readCurrent(dir, name, Math.max(old?.length ?? 0, next.length));
  const verdict = content === "other" ? "changed" : classifyEnvBackup(content, old, next);
  if (verdict === "finished") return "finished";
  if (verdict === "changed") {
    console.warn(`[env-files] ${name} changed since an earlier save of it was interrupted: it was left as it is`);
    return "changed";
  }
  if (old !== null && content !== "other" && content?.equals(old)) return "restored";
  return restore(dir, name, backup, sidecar, false);
}

/** The env file as {@link readCurrent} found it. */
interface Current {
  /** Its bytes, null when it is not there, or `other`: a link, not a regular file, or larger than was asked for. */
  content: Buffer | null | "other";
  /** Which file it is; null when there is none, or it is a link or not a regular file. */
  id: FileId | null;
}

/**
 * The env file `name` as it is, for judging its state (anything not a regular file of a size
 * a write of ours could leave is `other`).
 */
async function readCurrent(dir: string, name: string, maxBytes: number): Promise<Current> {
  let handle: FileHandle;
  try {
    handle = await open(join(dir, name), constants.O_RDONLY | SAFE_OPEN);
  } catch (err) {
    const code = errnoOf(err);
    if (code === "ENOENT") return { content: null, id: null };
    if (code === "ELOOP" || code === "EMLINK" || code === "EISDIR" || code === "ENXIO") return { content: "other", id: null };
    throw err;
  }
  try {
    if (!(await handle.stat()).isFile()) return { content: "other", id: null };
    return { content: (await readBounded(handle, maxBytes)) ?? "other", id: await fileIdOf(handle) };
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * The env files in `dir` that have a sidecar beside them, by the env file's name: a write of
 * them that nobody has settled. Found by the sidecar's name, so a created file that is gone
 * is named too.
 */
export async function envNamesWithBackup(dir: string): Promise<string[]> {
  const entries = await readdir(dir).catch((err: unknown) => {
    if (errnoOf(err) === "ENOENT" || errnoOf(err) === "ENOTDIR") return [] as string[];
    throw err;
  });
  const names: string[] = [];
  for (const entry of entries) {
    const name = /^\.(.+)\.anpan-backup$/.exec(entry)?.[1];
    if (name !== undefined && isEnvFileName(name)) names.push(name);
  }
  return sortEnvFiles(names);
}

/**
 * Make `bytes` the content of the env file `name` in `dir` again, in place, or as a new file
 * if it is gone. In place only into the file the sidecar `backup` names (when known): see
 * {@link restore}.
 *
 * A file made again is a new file, which the sidecar (open as `sidecar`) must name from then
 * on: otherwise a restoration stopped while it fills it would be found next time in a file
 * that is not the one recorded, taken for another's, and the old bytes dropped. So the
 * identity is set to "not known" (synced) before the file is made, and to the new file's
 * (synced) once it exists, as a save that creates a file does.
 */
async function restoreBytes(dir: string, name: string, bytes: Buffer, backup: BackupContent, sidecar: FileHandle): Promise<void> {
  const target = join(dir, name);
  const existing = await openExisting(target, name);
  if (existing) {
    try {
      await assertWritableInPlace(existing, name);
      // Judged on the handle that is written through, so no swap after a look can get past it.
      if (replaced(backup.id, await fileIdOf(existing))) throw replacedError(name);
      await writeAll(existing, bytes);
    } finally {
      await existing.close();
    }
    return;
  }
  // A sidecar without the field (the first builds of this version) knows no file anyway.
  const recorded = backup.id;
  if (backup.idOffset !== null && recorded !== null) {
    await writeId(sidecar, backup.idOffset, null);
    backup.id = null;
  }
  let created: FileHandle | null;
  try {
    created = await createNew(dir, target, name);
  } catch (err) {
    // Nothing of ours left at the name: the identity goes back, so a file someone makes there
    // before the next try is taken for theirs, not filled with the old bytes. If an empty file
    // of ours could not be removed, "not known" stays, and the next try fills that file.
    const left = await lstat(target).then(() => true, (e: unknown) => errnoOf(e) !== "ENOENT");
    if (!left) await putIdBack(sidecar, backup, recorded);
    throw err;
  }
  if (!created) {
    // Someone else's file took the name first: it is not the one the sidecar names.
    await putIdBack(sidecar, backup, recorded);
    throw new EnvFileError(`${name} kept changing while it was put back; it was not`, 422);
  }
  try {
    if (backup.idOffset !== null) {
      backup.id = await fileIdOf(created);
      await writeId(sidecar, backup.idOffset, backup.id);
    }
    await writeAll(created, bytes);
  } catch (err) {
    await removeIfOurs(target, created).catch(() => {});
    throw err;
  } finally {
    await created.close().catch(() => {});
  }
}

/**
 * Write the identity `id` the sidecar named before a restoration set it to "not known", when
 * that restoration made no file after all. Best effort: the restoration's own failure is what
 * is reported, and a sidecar left saying "not known" is judged by content, as before.
 */
async function putIdBack(sidecar: FileHandle, backup: BackupContent, id: FileId | null): Promise<void> {
  if (backup.idOffset === null || id === null || backup.id !== null) return;
  try {
    await writeId(sidecar, backup.idOffset, id);
    backup.id = id;
  } catch {
    // Left "not known"; see above.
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
 * Write `bytes` over the file open as `handle`, which is closed after, with what it held and
 * what it is to hold kept in its sidecar first (see writeEnvFile). A failure leaves both.
 */
async function replaceInPlace(handle: FileHandle, dir: string, name: string, bytes: Buffer): Promise<void> {
  try {
    await assertWritableInPlace(handle, name);
    const before = await handle.readFile();
    const backup = await makeBackup(dir, name, before, bytes, await fileIdOf(handle));
    // Closed, not removed, whatever happens: see writeEnvFile.
    try {
      await writeAll(handle, bytes);
    } finally {
      await backup.handle.close().catch(() => {});
    }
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
    // The original failure is what is reported; a file that stays is dealt with by the
    // sidecar of the write that asked for it.
    await removeIfOurs(target, handle).catch(() => {});
    await handle.close().catch(() => {});
    throw err;
  }
}

/**
 * Fill the new file open as `handle` with `bytes`. Its sidecar, which records that it did not
 * exist, stays whatever happens, and with it the means to remove the file again.
 */
async function fillNew(handle: FileHandle, bytes: Buffer, backup: Backup): Promise<void> {
  try {
    await recordCreated(backup, handle);
    await writeAll(handle, bytes);
  } finally {
    await handle.close().catch(() => {});
    await backup.handle.close().catch(() => {});
  }
}

/**
 * Remove `target` if it is still the file open as `handle`. Once the handle is closed its
 * stat is gone, so this is called with it open.
 *
 * Only a name that is not there is taken as removed: any other failure to look (an error
 * from either stat, or from the removal itself) is thrown, so that a caller reporting a
 * clean-up does not report one that did not happen.
 */
async function removeIfOurs(target: string, handle: FileHandle): Promise<void> {
  const mine = await handle.stat();
  const now = await lstat(target).catch((err: unknown) => {
    if (errnoOf(err) === "ENOENT") return null;
    throw err;
  });
  if (now && mine.dev === now.dev && mine.ino === now.ino) await rm(target, { force: true });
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
