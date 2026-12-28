/**
 * The name "Wrap in new folder…" suggests for the entries it wraps. Pure, so it is tested
 * without a DOM (tests/wrap-folder.test.ts).
 */
import { MAX_NAME_BYTES, entryNameProblem, splitName } from "../../../../lib/entry-names";

/** What the suggestion falls back to. */
export const DEFAULT_FOLDER_NAME = "New folder";

/** Fewest characters a common prefix must keep to be suggested. */
const MIN_PREFIX = 3;

/** What a name is left with after its trailing separators go: spaces, "-", "_", ".", "(", "[". */
function trimEnd(text: string): string {
  return text.replace(/[\s\-_.([]+$/u, "");
}

/** The kind of a character, for telling whether two of them are in the same word or number. */
function kind(ch: string | undefined): "letter" | "digit" | "other" {
  if (ch === undefined) return "other";
  if (/\p{L}/u.test(ch)) return "letter";
  if (/\p{N}/u.test(ch)) return "digit";
  return "other";
}

/**
 * The longest prefix all of `names` share, cut back to where a word or a number starts if it
 * stops inside one ("Report202" of Report2023 and Report2024 is "Report"), then rid of its
 * trailing separators. Compared character by character, case and all.
 */
export function commonNamePrefix(names: readonly string[]): string {
  if (names.length === 0) return "";
  const chars = names.map(n => Array.from(n));
  let length = 0;
  for (;;) {
    const ch = chars[0]![length];
    if (ch === undefined || chars.some(c => c[length] !== ch)) break;
    length++;
  }
  let end = length;
  const last = kind(chars[0]![end - 1]);
  // Inside a word or a number when, in any name, the next character is of the same kind as
  // the last one shared: then the shared part ends mid-way, and is cut back to its start.
  const midWord = last !== "other" && chars.some(c => kind(c[end]) === last);
  if (midWord) while (end > 0 && kind(chars[0]![end - 1]) === last) end--;
  return trimEnd(chars[0]!.slice(0, end).join(""));
}

/**
 * The suggested name before checking what is taken. Several entries: the prefix their names
 * share (a file's without its extension), if it keeps at least three characters. One file:
 * its name without the extension. Anything else: "New folder".
 */
export function baseFolderName(entries: readonly { name: string; isDir: boolean }[]): string {
  const stems = entries.map(e => splitName(e.name, e.isDir).stem);
  let base = "";
  if (entries.length === 1) base = entries[0]!.isDir ? "" : trimEnd(stems[0]!);
  else if (entries.length > 1) base = commonNamePrefix(stems);
  if (entries.length > 1 && Array.from(base).length < MIN_PREFIX) base = "";
  return base !== "" && entryNameProblem(base) === null ? base : DEFAULT_FOLDER_NAME;
}

/** `text`'s length in UTF-8 bytes, what the filesystem's name limit counts. */
function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * `text` cut to at most `max` UTF-8 bytes, a whole character at a time (a grapheme: an
 * accent stays with its letter, an emoji with its modifiers), then rid of trailing separators.
 */
export function truncateToBytes(text: string, max: number): string {
  if (byteLength(text) <= max) return text;
  let out = "";
  let used = 0;
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) {
    const size = byteLength(segment);
    if (used + size > max) break;
    out += segment;
    used += size;
  }
  return trimEnd(out);
}

/**
 * `base`, or the first of "base (2)", "base (3)", … that no entry of the folder has. A base
 * too long to take the number within the 255-byte name limit is shortened to make room for it.
 */
export function firstFreeName(base: string, taken: Iterable<string>): string {
  const names = new Set(taken);
  if (!names.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = ` (${n})`;
    const candidate = `${truncateToBytes(base, MAX_NAME_BYTES - byteLength(suffix))}${suffix}`;
    if (!names.has(candidate)) return candidate;
  }
}

/** The name to suggest for a folder wrapping `entries` in a folder whose entries are named `taken`. */
export function suggestFolderName(entries: readonly { name: string; isDir: boolean }[], taken: Iterable<string>): string {
  return firstFreeName(baseFolderName(entries), taken);
}

/**
 * Why `name` cannot be the new folder's name in a folder holding `taken`, or null when it can.
 * Any name already there is refused, a wrapped entry's included: the folder is new.
 */
export function folderNameProblem(name: string, taken: Iterable<string>): string | null {
  const problem = entryNameProblem(name);
  if (problem) return problem;
  for (const t of taken) if (t === name) return "An entry with this name already exists";
  return null;
}
