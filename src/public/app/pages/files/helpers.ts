import type { FileEntry } from "./types";
import { IMAGE_EXTS, VIDEO_EXTS, AUDIO_EXTS, ARCHIVE_EXTS } from "./constants";

/**
 * The checked entries once the context menu opens on `path`: that entry is added to what is
 * already checked, never swapped for it, and stays checked when the menu closes. The same set
 * comes back when it was checked already, so nothing re-renders for it.
 */
export function selectionWithContextEntry(selected: Set<string>, path: string): Set<string> {
  if (selected.has(path)) return selected;
  return new Set(selected).add(path);
}

/**
 * What a context menu opened on `clicked` acts on with its multi-entry actions: the checked
 * entries in listing order, which include `clicked` once selectionWithContextEntry has run.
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

/**
 * Orders directory listings that arrive out of order.
 *
 * A navigation supersedes every load started before it. A background refresh (after a job
 * finished, say) never supersedes anything: it counts only until the next navigation starts,
 * so a slow refresh of the folder just left cannot pull the user back into it.
 */
export class ListingGate {
  private generation = 0;

  /** A navigation starts; its token goes stale when the next one starts. */
  navigate(): number { return ++this.generation; }

  /** A background refresh starts; its token goes stale when any navigation starts. */
  refresh(): number { return this.generation; }

  /** Whether a load started with `token` may still show its result. */
  current(token: number): boolean { return token === this.generation; }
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

/** Collapse duplicate slashes and strip trailing slash, always keep leading /. */
export function normalizePath(p: string): string {
  const normalized = p.replace(/\/+/g, "/").replace(/\/$/, "");
  return normalized || "/";
}

/** Return the parent directory of a path, or "/" if already at root. */
export function parentPath(p: string): string {
  const clean = normalizePath(p);
  if (clean === "/") return "/";
  const idx = clean.lastIndexOf("/");
  return idx <= 0 ? "/" : clean.slice(0, idx);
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
