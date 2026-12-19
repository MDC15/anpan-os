import type { FileEntry } from "./types";
import { IMAGE_EXTS, VIDEO_EXTS, AUDIO_EXTS, ARCHIVE_EXTS } from "./constants";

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
