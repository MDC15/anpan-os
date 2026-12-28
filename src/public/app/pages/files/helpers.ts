import type { FileEntry } from "./types";
import { IMAGE_EXTS, VIDEO_EXTS, AUDIO_EXTS, ARCHIVE_EXTS } from "./constants";
import { splitName } from "../../../../lib/entry-names";

/**
 * The checked entries once the context menu opens on `path`, the way Explorer and Finder do
 * it: an entry already checked keeps the whole selection (the same set comes back, so nothing
 * re-renders for it), and any other entry becomes the only checked one. Adding it to what was
 * checked instead made every right-click grow the selection, so a menu meant for one file
 * acted on files checked long before.
 */
export function selectionWithContextEntry(selected: Set<string>, path: string): Set<string> {
  if (selected.has(path)) return selected;
  return new Set([path]);
}

/** What a click on an entry in the listing does. */
export type ClickIntent = "open" | "select" | "toggle" | "range" | "range-add";

/**
 * What a click on an entry means, by its modifier keys and what made it:
 *
 * - Ctrl/Cmd+Shift adds the range from the anchor to the selection, Shift selects only that
 *   range, Ctrl/Cmd toggles the entry: as in Explorer and Finder.
 * - A plain mouse or pen click selects only the entry (a double-click opens it).
 * - A plain tap on a touch screen opens it: a double tap is no gesture there, and the row's
 *   checkbox is how touch selects. `pointerType` is "touch" for a tap; where the browser does
 *   not say (an older Safari, or ""), a coarse primary pointer counts as touch.
 */
export function clickIntent(
  click: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; pointerType?: string },
  coarsePointer: boolean,
): ClickIntent {
  const mod = click.ctrlKey || click.metaKey;
  if (click.shiftKey) return mod ? "range-add" : "range";
  if (mod) return "toggle";
  const touch = click.pointerType === "touch" || (!click.pointerType && coarsePointer);
  return touch ? "open" : "select";
}

/**
 * The selection after a Shift+click on `clicked`: every entry from the anchor to it, in the
 * order shown (after the filter and the dotfile toggle), added to `selected` with `add`
 * (Ctrl+Shift), else in its place. An anchor not shown (none yet, or filtered out) starts the
 * range at `clicked` itself.
 */
export function rangeSelection(
  shown: readonly { path: string }[],
  anchor: string | null,
  clicked: string,
  selected: ReadonlySet<string>,
  add: boolean,
): Set<string> {
  const to = shown.findIndex(e => e.path === clicked);
  if (to < 0) return new Set(selected);
  const found = anchor === null ? -1 : shown.findIndex(e => e.path === anchor);
  const from = found < 0 ? to : found;
  const [lo, hi] = from <= to ? [from, to] : [to, from];
  const range = shown.slice(lo, hi + 1).map(e => e.path);
  return add ? new Set([...selected, ...range]) : new Set(range);
}

/**
 * What a context menu opened on `clicked` acts on with its multi-entry actions: the checked
 * entries in listing order, which include `clicked` once selectionWithContextEntry has run
 * (all of them when it was among them, only it otherwise).
 * Never empty: should `clicked` not be among them, it is still what the menu was opened on.
 */
export function contextTargets(entries: readonly FileEntry[], selected: ReadonlySet<string>, clicked: FileEntry): FileEntry[] {
  const targets = entries.filter(e => selected.has(e.path));
  return targets.some(e => e.path === clicked.path) ? targets : [...targets, clicked];
}

/** "1 item", "4 items". */
export function itemCount(n: number): string {
  return `${n} item${n === 1 ? "" : "s"}`;
}

/** Up to `max` names to list in a confirmation, and how many are left out ("and N more"). */
export function summarizeNames(names: readonly string[], max = 8): { shown: string[]; more: number } {
  // One over the limit lists them all: "and 1 more" saves no space.
  if (names.length <= max + 1) return { shown: [...names], more: 0 };
  return { shown: names.slice(0, max), more: names.length - max };
}

/** What a listing started with; see {@link ListingGate}. */
export interface ListingToken {
  readonly generation: number;
  /** The refresh's own number; null for a navigation (or a plain mark). */
  readonly refresh: number | null;
}

/**
 * Orders directory listings that arrive out of order.
 *
 * A navigation supersedes every load started before it. A background refresh (after a job
 * finished, say) never supersedes a navigation: it counts only until the next navigation
 * starts, so a slow refresh of the folder just left cannot pull the user back into it.
 * Refreshes are ordered among themselves as well: a later one supersedes an earlier one, so
 * two jobs finishing close together cannot end with the older listing on screen.
 */
export class ListingGate {
  private generation = 0;
  private refreshes = 0;

  /** A navigation starts; its token goes stale when the next navigation starts. */
  navigate(): ListingToken { return { generation: ++this.generation, refresh: null }; }

  /** A background refresh starts; stale when a navigation or a later refresh starts. */
  refresh(): ListingToken { return { generation: this.generation, refresh: ++this.refreshes }; }

  /** Where things stand, changing nothing: stale once a navigation starts. */
  mark(): ListingToken { return { generation: this.generation, refresh: null }; }

  /** Whether a load started with `token` may still show its result. */
  current(token: ListingToken): boolean {
    return token.generation === this.generation && (token.refresh === null || token.refresh === this.refreshes);
  }
}

export function formatSize(bytes: number): string {
  if (bytes === 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

export function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/**
 * Whether the server can extract this file: zip, tar, tar.gz and tgz, the formats Bun.Archive
 * reads. Mirrors archiveKind in src/lib/archives.ts, which the server checks again.
 */
export function isExtractable(name: string): boolean {
  return /\.(zip|tar|tar\.gz|tgz)$/i.test(name);
}

/**
 * Collapse duplicate slashes, strip a trailing slash, and for an absolute path resolve "." and
 * ".." the way the server does (Node's resolve, which is lexical), so one folder has one
 * spelling: "/data/media/.." and "/data" are the same key for the history, the breadcrumbs and
 * Up. ".." above "/" stays at "/".
 */
export function normalizePath(p: string): string {
  const normalized = p.replace(/\/+/g, "/").replace(/\/$/, "");
  if (!normalized.startsWith("/")) return normalized || "/";
  const names: string[] = [];
  for (const name of normalized.split("/")) {
    if (name === "" || name === ".") continue;
    if (name === "..") names.pop();
    else names.push(name);
  }
  return `/${names.join("/")}`;
}

/** Return the parent directory of a path, or "/" if already at root. */
export function parentPath(p: string): string {
  const clean = normalizePath(p);
  if (clean === "/") return "/";
  const idx = clean.lastIndexOf("/");
  return idx <= 0 ? "/" : clean.slice(0, idx);
}

/**
 * Why `dest` cannot take a copy or a move of `sources`, or null when it can: not a folder
 * being copied or moved, nor one inside it (it would copy into itself, without end), and not
 * the folder they are already in (a move would do nothing, and a copy would meet itself).
 */
export function transferProblem(op: "copy" | "move", sources: readonly string[], dest: string): string | null {
  const target = normalizePath(dest);
  for (const source of sources.map(normalizePath)) {
    const inside = source === "/" ? target.startsWith("/") : target === source || target.startsWith(`${source}/`);
    if (inside) return `A folder cannot be ${op === "copy" ? "copied" : "moved"} into itself`;
  }
  if (sources.some(source => parentPath(source) === target)) {
    return sources.length === 1 ? "It is already in this folder" : "They are already in this folder";
  }
  return null;
}

/** What Copy Path copies of each entry: its full path, its name, or its name without the extension. */
export type CopyPathKind = "path" | "name" | "stem";

/**
 * The text Copy Path puts on the clipboard for `entries`: one per line, in the order given.
 * A folder's or a dotfile's name has no extension, so "without the extension" is its whole name.
 */
export function copyPathText(entries: readonly Pick<FileEntry, "name" | "path" | "isDir">[], kind: CopyPathKind): string {
  return entries.map(e => kind === "path" ? e.path : kind === "name" ? e.name : splitName(e.name, e.isDir).stem).join("\n");
}

export function emojiForEntry(entry: FileEntry): string {
  if (entry.isDir) return "📁";
  if (IMAGE_EXTS.has(entry.ext))   return "🖼️";
  if (VIDEO_EXTS.has(entry.ext))   return "🎬";
  if (AUDIO_EXTS.has(entry.ext))   return "🎵";
  if (ARCHIVE_EXTS.has(entry.ext)) return "📦";
  const ext = entry.ext;
  if (["pdf"].includes(ext))                      return "📕";
  if (["doc","docx"].includes(ext))               return "📘";
  if (["xls","xlsx","csv","tsv"].includes(ext))   return "📊";
  if (["ppt","pptx"].includes(ext))               return "📙";
  if (["iso","img","dmg"].includes(ext))          return "💿";
  if (["exe","msi","deb","rpm","apk"].includes(ext)) return "⚙️";
  if (["key","pem","crt","cer"].includes(ext))    return "🔑";
  return "📄";
}
