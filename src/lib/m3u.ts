/**
 * Reading M3U / M3U8 playlists, as written by music players and taggers.
 *
 * Pure: the route reads the file and checks each track against the files root; this only
 * turns text into absolute paths. Entries that are not local files (http, rtsp …) are left
 * out, since the player plays files from the files root and nothing else.
 */

import { dirname, isAbsolute, resolve } from "node:path";

/** One track of a playlist file. */
export interface M3uEntry {
  /** Absolute, normalised path. */
  path:  string;
  /** The `#EXTINF` title, when the file gives one. */
  title: string | null;
}

/**
 * The file's text. `.m3u8` is UTF-8 by definition; plain `.m3u` is whatever the writing
 * program used, in practice UTF-8 or Windows-1252, so UTF-8 is tried first and the legacy
 * code page is the fallback for bytes that are not valid UTF-8.
 */
export function decodeM3u(bytes: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    text = new TextDecoder("windows-1252").decode(bytes);
  }
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** A `file:` URI's path, or null for any other scheme, which this player cannot play. */
function fromUri(line: string): string | null | undefined {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(line)?.[1];
  // A single letter is a Windows drive ("C:\Music\…"), not a scheme.
  if (!scheme || scheme.length === 1) return undefined;
  if (scheme.toLowerCase() !== "file") return null;
  try {
    const url = new URL(line);
    // file://nas/share/x.mp3 names a file on another machine, not /share/x.mp3 here.
    if (url.hostname !== "" && url.hostname.toLowerCase() !== "localhost") return null;
    const path = decodeURIComponent(url.pathname);
    // file:///C:/Music/x.mp3 has a drive in it, as a bare "C:\\…" entry does.
    return /^\/[a-z]:\//i.test(path) ? null : path;
  } catch {
    return null;
  }
}

/**
 * The tracks of a playlist at `playlistPath`, with relative entries resolved against its
 * folder. Windows separators are turned into slashes, so a playlist written on Windows with
 * relative paths still works; an entry with a drive letter cannot name a file here and is
 * dropped.
 */
export function parseM3u(text: string, playlistPath: string): M3uEntry[] {
  const base = dirname(playlistPath);
  const entries: M3uEntry[] = [];
  let title: string | null = null;

  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.trim();
    if (line === "") continue;
    if (line.startsWith("#")) {
      // #EXTINF:<seconds>[ attributes],<title> — the title belongs to the next entry.
      const info = /^#EXTINF:[^,]*,(.*)$/i.exec(line);
      if (info) title = info[1]!.trim() || null;
      continue;
    }

    const uriPath = fromUri(line);
    if (uriPath === null) { title = null; continue; }
    // Judged on the line as written, before its separators change: "\\\\nas\\share\\x.mp3" is a
    // network share and "C:x.mp3" a drive-relative path, and neither is a file under here.
    if (uriPath === undefined && (/^\\\\/.test(line) || /^[a-z]:/i.test(line))) { title = null; continue; }
    let path = uriPath ?? line.replace(/\\/g, "/");
    // A NUL cannot be in a path, and would cut it short wherever it reached the OS.
    if (path.includes("\0")) { title = null; continue; }
    path = isAbsolute(path) ? resolve(path) : resolve(base, path);

    entries.push({ path, title });
    title = null;
  }
  return entries;
}
