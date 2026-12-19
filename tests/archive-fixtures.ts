/**
 * Archives built byte by byte, for tests that need ones no honest tool would write: entries
 * named `../x` or `/etc/x`, links leading out, a Unicode path field that disagrees with the
 * name, an encrypted flag. Stored (uncompressed) zip and plain ustar only; enough to reach
 * the checks, and small enough to read.
 */

/** One zip entry. `symlinkTo` makes it a link with that target; `mode` sets Unix bits. */
export interface ZipFixtureEntry {
  name:       string;
  data?:      string;
  mode?:      number;
  symlinkTo?: string;
  /** General-purpose flags; 1 marks the entry encrypted. */
  flags?:     number;
  /** Raw extra field bytes for both headers. */
  extra?:     Uint8Array;
  /** Uncompressed size the central directory claims, when it should not tell the truth. */
  declaredSize?: number;
}

const enc = new TextEncoder();

function u16(n: number): Uint8Array { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, n, true); return b; }
function u32(n: number): Uint8Array { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n >>> 0, true); return b; }

function join(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** A stored zip archive holding `entries`, as Unix made it. */
export function makeZip(entries: ZipFixtureEntry[]): Uint8Array<ArrayBuffer> {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = enc.encode(e.name);
    const data = enc.encode(e.symlinkTo ?? e.data ?? "");
    const extra = e.extra ?? new Uint8Array(0);
    const crc = Bun.hash.crc32(data);
    const mode = e.symlinkTo !== undefined ? 0o120777 : (e.mode ?? (e.name.endsWith("/") ? 0o040755 : 0o100644));
    const flags = e.flags ?? 0;
    const local = join([
      u32(0x04034b50), u16(20), u16(flags), u16(0), u16(0), u16(0x21),
      u32(crc), u32(data.length), u32(data.length), u16(name.length), u16(extra.length), name, extra, data,
    ]);
    centrals.push(join([
      u32(0x02014b50), u16((3 << 8) | 20), u16(20), u16(flags), u16(0), u16(0), u16(0x21),
      u32(crc), u32(data.length), u32(e.declaredSize ?? data.length), u16(name.length), u16(extra.length), u16(0),
      u16(0), u16(0), u32(mode * 0x10000), u32(offset), name, extra,
    ]));
    locals.push(local);
    offset += local.length;
  }
  const cd = join(centrals);
  const eocd = join([u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length), u32(cd.length), u32(offset), u16(0)]);
  return join([...locals, cd, eocd]);
}

/** An Info-ZIP Unicode path extra field (0x7075) naming the entry `path`. */
export function unicodePathExtra(originalName: string, path: string): Uint8Array<ArrayBuffer> {
  const body = join([new Uint8Array([1]), u32(Bun.hash.crc32(enc.encode(originalName))), enc.encode(path)]);
  return join([u16(0x7075), u16(body.length), body]);
}

/** One tar entry. `type` is the ustar typeflag: "0" file, "2" symlink, "1" hard link, "5" folder. */
export interface TarFixtureEntry {
  name:      string;
  type?:     "0" | "1" | "2" | "3" | "5" | "6" | "S" | "x" | "g";
  data?:     string | Uint8Array;
  /** Declared size, when it should differ from the data's (a sparse entry, say). */
  size?:     number;
  linkname?: string;
  mode?:     number;
  /** Text for the size field as written, for a header that should not hold a number. */
  rawSize?:  string;
}

function field(text: string, length: number): Uint8Array {
  const out = new Uint8Array(length);
  out.set(enc.encode(text).subarray(0, length));
  return out;
}

function octal(n: number, length: number): Uint8Array {
  return field(n.toString(8).padStart(length - 1, "0"), length);
}

/** A 512-byte ustar header. */
function tarHeader(e: TarFixtureEntry, size: number): Uint8Array {
  const h = new Uint8Array(512);
  h.set(field(e.name, 100), 0);
  h.set(octal(e.mode ?? 0o644, 8), 100);
  h.set(octal(0, 8), 108);
  h.set(octal(0, 8), 116);
  h.set(e.rawSize !== undefined ? field(e.rawSize, 12) : octal(size, 12), 124);
  h.set(octal(1_700_000_000, 12), 136);
  h.set(enc.encode("        "), 148);
  h[156] = (e.type ?? "0").charCodeAt(0);
  h.set(field(e.linkname ?? "", 100), 157);
  h.set(enc.encode("ustar\u000000"), 257);
  const sum = h.reduce((n, b) => n + b, 0);
  h.set(field(sum.toString(8).padStart(6, "0") + "\u0000 ", 8), 148);
  return h;
}

/** A ustar archive holding `entries`. */
export function makeTar(entries: TarFixtureEntry[]): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  for (const e of entries) {
    const data = typeof e.data === "string" ? enc.encode(e.data) : (e.data ?? new Uint8Array(0));
    parts.push(tarHeader(e, e.size ?? data.length));
    if (data.length) {
      parts.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) parts.push(new Uint8Array(pad));
    }
  }
  parts.push(new Uint8Array(1024));
  return join(parts);
}

/** One PAX record, "len key=value\n", its length counted in bytes as the format requires. */
export function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  const bytes = enc.encode(body).length;
  let len = bytes + String(bytes).length;
  if (String(len).length !== String(bytes).length) len++;
  return `${len}${body}`;
}
