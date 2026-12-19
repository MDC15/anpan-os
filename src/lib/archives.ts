/**
 * Compress to zip and extract zip, tar and tar.gz for the file manager, with Bun.Archive.
 *
 * Both run as jobs: a large archive takes longer than a reverse proxy holds a request open,
 * and Bun.Archive works off the main thread, so the server keeps answering meanwhile.
 *
 * The server runs as root, so an archive is untrusted input that could write anywhere. What
 * Bun 1.5 does on its own, tried by hand when this was written: it rewrites `../x` and `/x`
 * entries to land inside the target, drops symlinks that are absolute or lead out of it, never
 * writes through such a link, skips hard links, devices and FIFOs, clears setuid and setgid,
 * refuses a zip entry that inflates past its declared size, and refuses zip entries that
 * inflate past 1,032 times the archive's size. This module does not rely on any of that:
 *
 *  - The archive's index is read first (the zip central directory, or every tar header), and
 *    an archive with an entry named outside the target, too many entries, more bytes than the
 *    limit or the free space, a password, or sparse files is refused before anything is written.
 *  - It is extracted into a fresh hidden folder beside the result, then checked again: a link
 *    that resolves outside, or anything that is not a file, folder or link, is removed, and
 *    setuid and setgid bits are cleared. Only then is it renamed into place, so a half-written
 *    or refused extraction never appears under the archive's name.
 *
 * Compression walks the selection without following symlinks: a link is skipped, never
 * archived as what it points to, which could lie outside the files root.
 */
import { lstat, mkdir, open, readdir, readlink, realpath, rename, rm, rmdir, statfs, chmod } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { JobError, type JobContext } from "./jobs";

/** What a compress or extract reports to: a job's context, or a stand-in in tests. */
export type ArchiveReporter = Pick<JobContext, "step" | "log" | "throwIfCancelled">;

export type ArchiveKind = "zip" | "tar" | "tar.gz";

export interface ArchiveLimits {
  /** Entries an archive may hold, to extract or to create. */
  maxEntries: number;
  /** Bytes an archive may expand to when extracted. */
  maxBytes: number;
  /**
   * Size of a tar or tar.gz file that may be extracted. Bun.Archive reads a tarball into
   * memory whole (a zip it reads from disk), so this bounds the memory an extraction takes.
   */
  maxTarFileBytes: number;
}

const GiB = 1024 ** 3;

/** Defaults; the size cap can be raised with `files.extract_max_gb`. */
export const DEFAULT_ARCHIVE_LIMITS: ArchiveLimits = {
  maxEntries: 100_000,
  maxBytes: 10 * GiB,
  maxTarFileBytes: 1 * GiB,
};

/** Space left free on the target's disk beyond what the extracted files take. */
const FREE_SPACE_MARGIN = 64 * 1024 ** 2;

/** "1.5 GB", for messages. */
export function formatBytes(bytes: number): string {
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return i === 0 ? `${n} bytes` : `${n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}

/** "1 file", "2,000 files". */
function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
}

// ─── Names ─────────────────────────────────────────────────────────────────────

/** The archive format a file name stands for, or null when it is not one this extracts. */
export function archiveKind(name: string): ArchiveKind | null {
  const lower = name.toLowerCase();
  if (lower.endsWith(".zip")) return "zip";
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "tar.gz";
  if (lower.endsWith(".tar")) return "tar";
  return null;
}

/** The name of an archive without its archive extension: "photos.tar.gz" → "photos". */
export function archiveStem(name: string): string {
  const lower = name.toLowerCase();
  for (const ext of [".tar.gz", ".tgz", ".tar", ".zip"]) {
    if (lower.endsWith(ext) && name.length > ext.length) return name.slice(0, -ext.length);
  }
  return name;
}

/**
 * Why an entry's name would place it outside the folder it is extracted to, or null.
 *
 * Backslashes count as separators, as Windows tools write them and Bun reads them, so
 * `..\x` is caught; a drive letter is refused too. A `.` segment, as in tar's "./dir/file",
 * is harmless and allowed. Non-ASCII bytes cannot form a separator or a dot in UTF-8 or in
 * CP437, the two encodings Bun reads names in, so checking the decoded name is enough.
 */
export function unsafeEntryName(name: string): string | null {
  if (name === "") return "an entry has no name";
  if (name.includes("\0")) return `"${printable(name)}" contains a NUL byte`;
  if (name.startsWith("/") || name.startsWith("\\")) return `"${printable(name)}" is an absolute path`;
  if (/^[A-Za-z]:/.test(name)) return `"${printable(name)}" names a drive`;
  if (name.split(/[\\/]/).includes("..")) return `"${printable(name)}" leads out of the folder`;
  return null;
}

/** A name safe to put in a message: control characters shown as "?". */
function printable(name: string): string {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  return name.replace(/[\x00-\x1f\x7f]/g, "?").slice(0, 200);
}

/**
 * Create `dir/name`, or `dir/stem (2)ext` and so on when taken, and return its path.
 *
 * `create` must fail with EEXIST when the path exists — `open(…, "wx")` or a plain `mkdir` —
 * so the name is reserved atomically: two operations at once never pick the same one, and
 * nothing that exists, a dangling symlink included, is ever replaced.
 */
export async function reserveUniquePath(
  dir: string, name: string, create: (path: string) => Promise<void>, ext = "",
): Promise<string> {
  const stem = ext && name.endsWith(ext) ? name.slice(0, -ext.length) : name;
  for (let n = 1; n <= 999; n++) {
    const candidate = join(dir, n === 1 ? name : `${stem} (${n})${ext}`);
    try {
      await create(candidate);
      return candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  throw new JobError(`Could not find a free name for ${name} in ${dir}`);
}

/** Reserve a file by creating it empty; it is replaced by the real one later. */
async function createFileExclusive(path: string): Promise<void> {
  await (await open(path, "wx")).close();
}

/** Reserve a folder by creating it; `rename` of a folder onto an empty one replaces it. */
async function createDirExclusive(path: string): Promise<void> {
  await mkdir(path);
}

// ─── Reading an archive's index ──────────────────────────────────────────────────

/** One entry as an archive's index describes it. */
export interface ArchiveEntry {
  name: string;
  /** Uncompressed size in bytes; 0 for anything but a file. */
  size: number;
  type: "file" | "dir" | "symlink" | "hardlink" | "other";
  /** A zip entry that needs a password. */
  encrypted?: boolean;
  /** A tar entry stored sparse, whose size on disk the header does not give. */
  sparse?: boolean;
  /** Other names the entry carries (a zip's Unicode path field), checked like its name. */
  aliases?: string[];
}

/** A zip central directory larger than this is refused: 100k entries take about 10 MB. */
const MAX_ZIP_INDEX_BYTES = 128 * 1024 ** 2;

const utf8 = new TextDecoder("utf-8", { fatal: true });
const latin1 = new TextDecoder("latin1");

/** A name from an archive: UTF-8 when it is valid UTF-8, else byte for byte. */
function decodeName(bytes: Uint8Array): string {
  try { return utf8.decode(bytes); } catch { return latin1.decode(bytes); }
}

async function readRange(path: string, start: number, end: number): Promise<Uint8Array> {
  return new Uint8Array(await Bun.file(path).slice(start, end).arrayBuffer());
}

/**
 * Every entry in a zip archive's central directory, without reading or inflating any data.
 *
 * The sizes listed are the ones Bun holds each entry to (it refuses one that inflates past
 * its declared size), so their sum bounds what extraction writes. Zip64 is read, so the
 * limits still hold for archives over 4 GB. The Info-ZIP Unicode path field is checked as
 * well as the plain name: Bun extracts under that one when present.
 */
export async function listZip(path: string, limits: ArchiveLimits): Promise<ArchiveEntry[]> {
  const size = Bun.file(path).size;
  const notZip = () => new JobError(`${basename(path)} is not a zip archive, or it is damaged`);
  if (size < 22) throw notZip();

  // The end-of-central-directory record is within the last 22 + 65,535 bytes (its comment).
  const tailStart = Math.max(0, size - (22 + 0xffff + 20));
  const tail = await readRange(path, tailStart, size);
  const tv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tv.getUint32(i, true) === 0x06054b50 && i + 22 + tv.getUint16(i + 20, true) <= tail.length) { eocd = i; break; }
  }
  if (eocd < 0) throw notZip();
  if (tv.getUint16(eocd + 4, true) !== 0 || tv.getUint16(eocd + 6, true) !== 0) {
    throw new JobError(`${basename(path)} is split over several files, which is not supported`);
  }
  let count = tv.getUint16(eocd + 10, true);
  let cdSize = tv.getUint32(eocd + 12, true);
  let cdOffset = tv.getUint32(eocd + 16, true);
  let cdEnd = tailStart + eocd;

  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const loc = eocd - 20;
    if (loc < 0 || tv.getUint32(loc, true) !== 0x07064b50) throw notZip();
    const z64At = Number(tv.getBigUint64(loc + 8, true));
    const z64 = await readRange(path, z64At, z64At + 56);
    const zv = new DataView(z64.buffer, z64.byteOffset, z64.byteLength);
    if (z64.length < 56 || zv.getUint32(0, true) !== 0x06064b50) throw notZip();
    count = Number(zv.getBigUint64(32, true));
    cdSize = Number(zv.getBigUint64(40, true));
    cdOffset = Number(zv.getBigUint64(48, true));
    cdEnd = z64At;
  }

  if (count > limits.maxEntries) {
    throw new JobError(`${basename(path)} has ${count.toLocaleString("en")} entries, more than the limit of ${limits.maxEntries.toLocaleString("en")}`);
  }
  if (cdSize > MAX_ZIP_INDEX_BYTES) throw new JobError(`${basename(path)} has an index too large to read`);

  // A self-extracting archive has a program in front, which shifts every offset: when the
  // directory is not where the record says, it is taken to end where the record begins.
  let cd = await readRange(path, cdOffset, cdOffset + cdSize);
  if (cd.length < 4 || new DataView(cd.buffer, cd.byteOffset).getUint32(0, true) !== 0x02014b50) {
    const start = cdEnd - cdSize;
    if (start < 0) throw notZip();
    cd = await readRange(path, start, cdEnd);
  }
  const v = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);

  const entries: ArchiveEntry[] = [];
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > cd.length || v.getUint32(p, true) !== 0x02014b50) throw notZip();
    const host = v.getUint16(p + 4, true) >> 8;
    const flags = v.getUint16(p + 8, true);
    let uncompressed = v.getUint32(p + 24, true);
    const nameLen = v.getUint16(p + 28, true);
    const extraLen = v.getUint16(p + 30, true);
    const commentLen = v.getUint16(p + 32, true);
    const external = v.getUint32(p + 38, true);
    if (p + 46 + nameLen + extraLen > cd.length) throw notZip();
    const name = decodeName(cd.subarray(p + 46, p + 46 + nameLen));

    const aliases: string[] = [];
    for (let e = p + 46 + nameLen; e + 4 <= p + 46 + nameLen + extraLen;) {
      const id = v.getUint16(e, true);
      const len = v.getUint16(e + 2, true);
      const body = e + 4;
      if (id === 0x0001 && uncompressed === 0xffffffff && len >= 8) uncompressed = Number(v.getBigUint64(body, true));
      if (id === 0x7075 && len >= 5) aliases.push(decodeName(cd.subarray(body + 5, body + len)));
      e = body + len;
    }

    // Unix and macOS hosts keep the mode in the high half of the external attributes.
    const mode = host === 3 || host === 19 ? external >>> 16 : 0;
    const format = mode & 0o170000;
    // Other hosts (MS-DOS, NTFS, VFAT) keep DOS attributes, where 0x10 marks a folder.
    const unix = host === 3 || host === 19;
    const isDir = name.endsWith("/") || format === 0o040000 || (!unix && (external & 0x10) !== 0);
    const type: ArchiveEntry["type"] =
      format === 0o120000 ? "symlink"
      : isDir ? "dir"
      : format === 0 || format === 0o100000 ? "file"
      : "other";

    entries.push({ name, size: type === "file" ? uncompressed : 0, type, encrypted: (flags & 1) === 1, aliases });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** A tar PAX header or GNU long name larger than this is refused rather than buffered. */
const MAX_TAR_META_BYTES = 1024 ** 2;

/** A numeric tar header field: octal text, or base-256 when its first byte has the top bit. */
function tarNumber(field: Uint8Array): number {
  if (field[0]! & 0x80) {
    let n = field[0]! & 0x7f;
    for (let i = 1; i < field.length; i++) n = n * 256 + field[i]!;
    return n;
  }
  const text = latin1.decode(field).replace(/\0.*$/s, "").trim();
  return text === "" ? 0 : parseInt(text, 8);
}

/** A NUL-terminated tar header string. */
function tarString(field: Uint8Array): string {
  const end = field.indexOf(0);
  return decodeName(end < 0 ? field : field.subarray(0, end));
}

/** The records of a PAX extended header: "len key=value\n" repeated. */
function parsePax(data: Uint8Array): Map<string, string> {
  const out = new Map<string, string>();
  const text = decodeName(data);
  let i = 0;
  while (i < text.length) {
    const space = text.indexOf(" ", i);
    if (space < 0) break;
    const len = parseInt(text.slice(i, space), 10);
    if (!(len > 0)) break;
    const record = text.slice(space + 1, i + len - 1);
    const eq = record.indexOf("=");
    if (eq > 0) out.set(record.slice(0, eq), record.slice(eq + 1));
    i += len;
  }
  return out;
}

/** Whether a 512-byte tar header's checksum is right; a wrong one means this is not a tar. */
function tarChecksumOk(h: Uint8Array): boolean {
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
  return sum === tarNumber(h.subarray(148, 156));
}

/**
 * Every entry in a tar or tar.gz, from its headers, reading the file once as a stream.
 *
 * File data is skipped, not kept, so memory stays flat however large the archive. The sum
 * of sizes is checked as it grows, so a gzip bomb is stopped once it passes the limit rather
 * than decompressed to the end. PAX and GNU long names and sizes are honoured, since they
 * are what an extractor uses.
 */
export async function listTar(path: string, gzip: boolean, limits: ArchiveLimits): Promise<ArchiveEntry[]> {
  const notTar = () => new JobError(`${basename(path)} is not a tar archive, or it is damaged`);
  const raw = Bun.file(path).stream();
  let stream: ReadableStream<Uint8Array> = raw;
  if (gzip) {
    const gunzip = new DecompressionStream("gzip");
    // Piped by hand: pipeThrough's types do not accept a transform written for BufferSource.
    raw.pipeTo(gunzip.writable).catch(() => {});
    stream = gunzip.readable;
  }

  const entries: ArchiveEntry[] = [];
  let total = 0;
  let pending: Uint8Array = new Uint8Array(0);
  /** Bytes of file data still to pass over. */
  let skip = 0;
  /** What the next block read is: a header, or the body of a PAX or long-name record. */
  type Want = { kind: "header" } | { kind: "meta"; type: string; size: number };
  // Widened by hand: the closures below change it, which control flow analysis cannot see.
  let want = { kind: "header" } as Want;
  let pax = new Map<string, string>();
  let longName: string | null = null;
  let ended = false;

  const padded = (n: number) => Math.ceil(n / 512) * 512;

  const onHeader = (h: Uint8Array) => {
    if (h.every(b => b === 0)) { ended = true; return; }
    if (!tarChecksumOk(h)) throw notTar();
    const type = String.fromCharCode(h[156]!);
    let size = tarNumber(h.subarray(124, 136));

    if (type === "x" || type === "g" || type === "L" || type === "K") {
      if (size > MAX_TAR_META_BYTES) throw new JobError(`${basename(path)} has a header too large to read`);
      want = { kind: "meta", type, size };
      return;
    }

    const magic = latin1.decode(h.subarray(257, 263));
    const prefix = magic === "ustar\0" ? tarString(h.subarray(345, 500)) : "";
    let name = tarString(h.subarray(0, 100));
    if (prefix) name = `${prefix}/${name}`;
    if (longName !== null) name = longName;
    if (pax.has("path")) name = pax.get("path")!;
    if (pax.has("size")) size = Number(pax.get("size"));
    const sparse = type === "S" || [...pax.keys()].some(k => k.startsWith("GNU.sparse."));

    const kind: ArchiveEntry["type"] =
      type === "0" || type === "\0" || type === "7" || type === "S" ? "file"
      : type === "5" ? "dir"
      : type === "2" ? "symlink"
      : type === "1" ? "hardlink"
      : "other";
    entries.push({ name, size: kind === "file" ? size : 0, type: kind, sparse });
    if (kind === "file") total += size;
    if (entries.length > limits.maxEntries) {
      throw new JobError(`${basename(path)} has more than the limit of ${limits.maxEntries.toLocaleString("en")} entries`);
    }
    if (total > limits.maxBytes) {
      throw new JobError(`${basename(path)} expands to more than the limit of ${formatBytes(limits.maxBytes)}`);
    }
    pax = new Map();
    longName = null;
    // Links, devices, FIFOs and folders have no data after the header, whatever their size
    // field says; every other type, unknown ones included, is followed by `size` bytes.
    skip = "123456".includes(type) ? 0 : padded(size);
  };

  const onMeta = (type: string, body: Uint8Array) => {
    if (type === "x") pax = parsePax(body);
    else if (type === "L") longName = tarString(body);
    // "K" (a long link target) and "g" (global PAX defaults) name nothing this check needs.
  };

  const reader = stream.getReader();
  try {
    while (!ended) {
      const { done, value } = await reader.read();
      if (done) break;
      const data = pending.length ? concat(pending, value) : value;
      let off = 0;
      while (!ended) {
        if (skip > 0) {
          const n = Math.min(skip, data.length - off);
          skip -= n;
          off += n;
          if (skip > 0) break;
        }
        const need = want.kind === "header" ? 512 : padded(want.size);
        if (data.length - off < need) break;
        const block = data.subarray(off, off + need);
        off += need;
        if (want.kind === "header") onHeader(block);
        else { onMeta(want.type, block.subarray(0, want.size)); want = { kind: "header" }; }
      }
      pending = data.slice(off);
    }
  } catch (err) {
    if (err instanceof JobError) throw err;
    throw gzip ? new JobError(`${basename(path)} is not a gzip-compressed tar archive, or it is damaged`) : notTar();
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (entries.length === 0 && !ended) throw notTar();
  return entries;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * Refuse an archive whose index breaks a rule; returns its totals when it does not.
 *
 * Hard links and special files are not refused: Bun skips them, and the check after
 * extraction removes anything of the kind all the same.
 */
export function checkEntries(archiveName: string, entries: ArchiveEntry[], limits: ArchiveLimits):
  { files: number; bytes: number; skipped: number } {
  if (entries.length > limits.maxEntries) {
    throw new JobError(`${archiveName} has ${entries.length.toLocaleString("en")} entries, more than the limit of ${limits.maxEntries.toLocaleString("en")}`);
  }
  let bytes = 0;
  let files = 0;
  let skipped = 0;
  for (const entry of entries) {
    const unsafe = [entry.name, ...(entry.aliases ?? [])].map(unsafeEntryName).find(r => r !== null);
    if (unsafe) throw new JobError(`${archiveName} was refused: ${unsafe}`);
    if (entry.encrypted) throw new JobError(`${archiveName} is password-protected, which is not supported`);
    if (entry.sparse) throw new JobError(`${archiveName} holds sparse files, which are not supported`);
    if (entry.type === "file") { files++; bytes += entry.size; }
    if (entry.type === "hardlink" || entry.type === "other") skipped++;
  }
  if (bytes > limits.maxBytes) {
    throw new JobError(`${archiveName} expands to ${formatBytes(bytes)}, more than the limit of ${formatBytes(limits.maxBytes)}`);
  }
  return { files, bytes, skipped };
}

// ─── After extraction ──────────────────────────────────────────────────────────

/**
 * Make an extracted tree safe to hand over, and count what is in it.
 *
 * Keeps a symlink only when it is relative and resolves to something inside `root`. A link
 * whose own text stays inside can still leave through another link (`d -> .` then
 * `e -> d/..`), so each is resolved for real, and the check repeats until nothing more is
 * removed: taking one link away can leave another dangling. A dangling link is removed too,
 * since what it would reach is not known yet.
 */
export async function sanitizeExtracted(root: string): Promise<{ files: number; dirs: number; links: number; removed: number; bytes: number }> {
  const canonicalRoot = await realpath(root);
  const inside = (p: string) => p === canonicalRoot || p.startsWith(canonicalRoot + "/");
  let files = 0, dirs = 0, removed = 0, bytes = 0;
  const links: string[] = [];

  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const name of await readdir(dir)) {
      const path = join(dir, name);
      const info = await lstat(path);
      if (info.isSymbolicLink()) links.push(path);
      else if (info.isDirectory()) { dirs++; stack.push(path); }
      else if (info.isFile()) {
        files++;
        bytes += info.size;
        if (info.mode & 0o6000) await chmod(path, info.mode & 0o1777);
      } else {
        await rm(path, { force: true });
        removed++;
      }
    }
  }

  let kept = links;
  for (;;) {
    const next: string[] = [];
    for (const link of kept) {
      const target = await readlink(link);
      const resolved = isAbsolute(target) ? null : await realpath(link).catch(() => null);
      if (resolved && inside(resolved)) next.push(link);
      else { await rm(link, { force: true }); removed++; }
    }
    if (next.length === kept.length) break;
    kept = next;
  }
  return { files, dirs, links: kept.length, removed, bytes };
}

// ─── Extract ─────────────────────────────────────────────────────────────────────

/** Short random suffix for the hidden staging folder. */
function stagingName(): string {
  return `.anpan-extract-${crypto.randomUUID().slice(0, 8)}`;
}

/** Bun's error codes, as messages for people. */
function extractFailure(err: unknown, name: string): JobError {
  const e = err as NodeJS.ErrnoException;
  switch (e.code) {
    case "ERR_ZIP_MISSING_PASSWORD":
    case "ERR_ZIP_INVALID_PASSWORD": return new JobError(`${name} is password-protected, which is not supported`);
    case "ENOSPC": return new JobError("The disk is full");
    default: return new JobError(`Could not extract ${name}: ${e.message ?? String(err)}`);
  }
}

/**
 * Extract `archive` into a new folder in `destDir` and return the folder's path.
 *
 * The folder is named after the archive (`photos.zip` → `photos`), or `photos (2)` when that
 * is taken. An archive holding a single folder at its top gives that folder instead, under
 * its own name, so `project.zip` holding `project/` does not become `project/project`.
 * Nothing in `destDir` is ever replaced.
 */
export async function extractArchive(
  ctx: ArchiveReporter, archive: string, destDir: string, limits: ArchiveLimits = DEFAULT_ARCHIVE_LIMITS,
): Promise<string> {
  const name = basename(archive);
  const kind = archiveKind(name);
  if (!kind) throw new JobError(`${name} is not a zip, tar or tar.gz archive`);

  ctx.step("Reading the archive's index");
  if (kind !== "zip" && Bun.file(archive).size > limits.maxTarFileBytes) {
    throw new JobError(`${name} is larger than ${formatBytes(limits.maxTarFileBytes)}; tar archives that large are read into memory to extract, so they are refused`);
  }
  const entries = kind === "zip" ? await listZip(archive, limits) : await listTar(archive, kind === "tar.gz", limits);
  const { files, bytes, skipped } = checkEntries(name, entries, limits);
  ctx.log(`${name}: ${plural(files, "file", "files")}, ${formatBytes(bytes)}`);
  if (skipped) ctx.log(`${plural(skipped, "hard link or special file", "hard links or special files")} will not be extracted`);

  const fs = await statfs(destDir);
  const free = fs.bavail * fs.bsize;
  if (bytes + FREE_SPACE_MARGIN > free) {
    throw new JobError(`Not enough free space: ${name} needs ${formatBytes(bytes)}, and ${formatBytes(free)} is free`);
  }
  ctx.throwIfCancelled();

  const staging = join(destDir, stagingName());
  await mkdir(staging);
  try {
    ctx.step(`Extracting ${plural(files, "file", "files")}`);
    try {
      await new Bun.Archive(Bun.file(archive)).extract(staging);
    } catch (err) {
      throw extractFailure(err, name);
    }
    ctx.throwIfCancelled();

    // One folder at the top: hand that over, under its own name. Decided before the check,
    // which must then judge links against that folder: `app/up -> ..` stays inside the
    // staging folder but would lead out of `app` once it is moved into place.
    const top = await readdir(staging);
    const single = top.length === 1 ? join(staging, top[0]!) : null;
    const singleIsDir = single ? (await lstat(single)).isDirectory() : false;
    const source = single && singleIsDir ? single : staging;
    const finalName = single && singleIsDir ? top[0]! : archiveStem(name);

    ctx.step("Checking the extracted files");
    const result = await sanitizeExtracted(source);
    if (result.removed) ctx.log(`Removed ${plural(result.removed, "link or special file", "links or special files")} leading outside the folder`);

    ctx.step("Moving into place");
    const target = await reserveUniquePath(destDir, finalName, createDirExclusive);
    try {
      await rename(source, target);
    } catch (err) {
      await rmdir(target).catch(() => {});
      throw err;
    }
    if (source !== staging) await rmdir(staging).catch(() => {});
    ctx.log(`Extracted ${plural(result.files, "file", "files")} and ${plural(result.dirs, "folder", "folders")} into ${basename(target)}`);
    return target;
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

// ─── Compress ────────────────────────────────────────────────────────────────────

type ZipInput = Record<string, Bun.BunFile | { data: string; mode: number }>;

/**
 * Compress `sources` into a new zip in `destDir` and return its path.
 *
 * Each source goes in under its own name. One source gives `<name>.zip`, several give
 * `Archive.zip`, and `name (2).zip` when that is taken; nothing is ever replaced. Symlinks
 * and special files are skipped, never followed. Bun writes the zip to a temporary file and
 * renames it over the reserved name only once it is complete.
 */
export async function compressToZip(
  ctx: ArchiveReporter, sources: string[], destDir: string, limits: ArchiveLimits = DEFAULT_ARCHIVE_LIMITS,
): Promise<string> {
  if (sources.length === 0) throw new JobError("Nothing to compress");
  const names = sources.map(s => basename(s));
  if (new Set(names).size !== names.length) throw new JobError("Two of the items have the same name");

  ctx.step("Listing files");
  const input: ZipInput = {};
  let count = 0, bytes = 0, skipped = 0;
  const add = (key: string, value: ZipInput[string]) => {
    if (++count > limits.maxEntries) {
      throw new JobError(`More than the limit of ${limits.maxEntries.toLocaleString("en")} files and folders`);
    }
    input[key] = value;
  };

  for (const source of sources) {
    const stack: Array<{ path: string; key: string }> = [{ path: source, key: basename(source) }];
    while (stack.length) {
      const { path, key } = stack.pop()!;
      // Gone since its folder was read: left out, as if it had been deleted a moment sooner.
      const info = await lstat(path).catch((err: NodeJS.ErrnoException) => { if (err.code === "ENOENT") return null; throw err; });
      if (!info) continue;
      if (info.isSymbolicLink()) { skipped++; continue; }
      if (info.isDirectory()) {
        add(`${key}/`, { data: "", mode: info.mode & 0o777 });
        for (const child of await readdir(path)) stack.push({ path: join(path, child), key: `${key}/${child}` });
      } else if (info.isFile()) {
        add(key, Bun.file(path));
        bytes += info.size;
      } else {
        skipped++;
      }
    }
    ctx.throwIfCancelled();
  }
  if (count === 0) throw new JobError("Nothing to compress: links and special files are not included");
  if (skipped) ctx.log(`Skipping ${plural(skipped, "symbolic link or special file", "symbolic links or special files")}`);

  const zipName = sources.length === 1 ? `${names[0]}.zip` : "Archive.zip";
  const out = await reserveUniquePath(destDir, zipName, createFileExclusive, ".zip");
  try {
    ctx.step(`Compressing ${plural(count, "item", "items")} (${formatBytes(bytes)}) into ${basename(out)}`);
    await Bun.Archive.write(out, input, { format: "zip" });
    // Bun.Archive.write cannot be interrupted; a cancel during it takes effect here.
    ctx.throwIfCancelled();
  } catch (err) {
    await rm(out, { force: true }).catch(() => {});
    if (err instanceof JobError) throw err;
    const e = err as NodeJS.ErrnoException;
    throw new JobError(e.code === "ENOSPC" ? "The disk is full" : `Could not write ${basename(out)}: ${e.message ?? String(err)}`);
  }
  ctx.log(`Wrote ${basename(out)} (${formatBytes(Bun.file(out).size)})`);
  return out;
}
