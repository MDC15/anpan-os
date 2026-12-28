/**
 * What Files' context menu on an entry holds, worked out from what it acts on: the icon row
 * at the top (Cut, Copy, Rename, Delete, and Paste when opened on one folder), then the list
 * grouped by topic, with only the items that apply. Pure, so its structure is tested without a DOM (tests/context-menu-model.test.ts);
 * FilesPage gives each item its icon and its action.
 */
import { isExtractable, itemCount, transferProblem } from "./helpers";

/** A button of the icon row. */
export interface RowButton {
  id: "cut" | "copy" | "paste" | "rename" | "delete";
  /** Its accessible name and tooltip ("Cut 3 items", "Delete…"). */
  label: string;
  disabled: boolean;
  /** Why it is off, when it is (shown as its tooltip). */
  reason?: string;
}

/** Every item the list can hold. */
export type ItemId =
  | "open" | "download" | "paste-here"
  | "copy-to" | "move-to" | "wrap"
  | "copy-path-full" | "copy-path-name" | "copy-path-stem"
  | "compress" | "extract-here" | "extract-to"
  | "music-open" | "music-next" | "music-queue" | "music-playlist" | "music-folder" | "music-m3u"
  | "convert-mp3" | "edit-id3" | "convert-folder"
  | "share" | "remove-share" | "permissions" | "info";

/** One item of the list. */
export interface MenuItem { kind: "item"; id: ItemId; label: string }
/** A submenu: shown only with two items or more (one item stands in the list on its own). */
export interface MenuGroup { kind: "group"; id: "organize" | "copy-path" | "archive" | "music" | "convert"; label: string; items: MenuItem[] }
export interface MenuSeparator { kind: "separator" }
export type MenuNode = MenuItem | MenuGroup | MenuSeparator;

/** What the menu needs to know about what it was opened on. */
export interface MenuInput {
  /** The entry right-clicked: the single-entry actions (Open, Info…) act on it. */
  entry: { name: string; path: string; isDir: boolean; ext: string };
  /** What the multi-entry actions act on: every checked entry (the right-clicked one included). */
  targets: readonly { path: string }[];
  /** The folder on screen. */
  currentPath: string;
  clipboard: { op: "copy" | "cut"; paths: readonly string[] } | null;
  /** What the Music Player offers for the entry (see musicKind), or null for nothing. */
  music: { kind: "folder" } | { kind: "m3u" } | { kind: "audio"; tracks: number } | null;
  /** Shares are available (Samba set up and allowed). */
  sharing: boolean;
  /** The entry is shared by anpan-os, so it offers Remove Share rather than Share…. */
  shared: boolean;
}

/**
 * Whether Paste goes into the entry the menu was opened on: only when that is one folder, on
 * its own. Then Paste is an icon of the row, named after the folder. Anything else (a file,
 * several entries) offers "Paste Here" in the list instead, into the folder on screen, so
 * where a paste lands is never a guess.
 */
export function pastesIntoEntry(input: Pick<MenuInput, "entry" | "targets">): boolean {
  return input.entry.isDir && input.targets.length <= 1;
}

/** Where Paste from the entry's menu puts things: into the one folder right-clicked, else the folder on screen. */
export function pasteDestination(input: Pick<MenuInput, "entry" | "targets" | "currentPath">): string {
  return pastesIntoEntry(input) ? input.entry.path : input.currentPath;
}

/** Why the clipboard cannot be pasted into `dest`, or undefined when it can. */
function pasteProblem(clip: MenuInput["clipboard"], dest: string): string | undefined {
  if (!clip || clip.paths.length === 0) return "Nothing to paste";
  return transferProblem(clip.op === "copy" ? "copy" : "move", clip.paths, dest) ?? undefined;
}

/** The icon row: Cut, Copy, Paste (only into one right-clicked folder), Rename, Delete. */
export function iconRow(input: MenuInput): RowButton[] {
  const n = input.targets.length;
  const count = n > 1 ? ` ${itemCount(n)}` : "";
  const clip = input.clipboard;
  const paste: RowButton[] = [];
  if (pastesIntoEntry(input)) {
    const reason = pasteProblem(clip, input.entry.path);
    const what = clip && clip.paths.length > 0 ? ` ${itemCount(clip.paths.length)}` : "";
    paste.push({ id: "paste", label: `Paste${what} into “${input.entry.name}”`, disabled: reason !== undefined, reason });
  }
  return [
    { id: "cut",    label: `Cut${count}`, disabled: false },
    { id: "copy",   label: `Copy${count}`, disabled: false },
    ...paste,
    // Several checked: one dialog renames them all, by rules (the batch rename).
    { id: "rename", label: n > 1 ? `Rename${count}…` : "Rename…", disabled: false },
    { id: "delete", label: `Delete${count}…`, disabled: false },
  ];
}

/** A group from its items: left out with none, one item stands alone, two or more make a submenu. */
function group(id: MenuGroup["id"], label: string, items: MenuItem[]): MenuNode[] {
  if (items.length === 0) return [];
  if (items.length === 1) return [items[0]!];
  return [{ kind: "group", id, label, items }];
}

const item = (id: ItemId, label: string): MenuItem => ({ kind: "item", id, label });

/** Sections joined by separators, leaving out the empty ones. */
function sections(...parts: MenuNode[][]): MenuNode[] {
  const out: MenuNode[] = [];
  for (const part of parts.filter(p => p.length > 0)) {
    if (out.length > 0) out.push({ kind: "separator" });
    out.push(...part);
  }
  return out;
}

/**
 * The list below the icon row: Open and Download; then Organize, Copy Path, Archive, Music
 * and Convert / Tags as submenus (each only with what applies, a lone item on its own); then
 * Share, Permissions and Info.
 */
export function entryMenu(input: MenuInput): MenuNode[] {
  const { entry } = input;
  const n = input.targets.length;
  const count = n > 1 ? ` ${itemCount(n)}` : "";

  const top: MenuNode[] = [item("open", "Open")];
  if (!entry.isDir) top.push(item("download", "Download"));
  // Not into the entry (see pastesIntoEntry): into the folder on screen, said in words.
  const clip = input.clipboard;
  if (!pastesIntoEntry(input) && clip && clip.paths.length > 0 && pasteProblem(clip, input.currentPath) === undefined) {
    top.push(item("paste-here", `Paste ${itemCount(clip.paths.length)} Here`));
  }

  const organize = group("organize", "Organize", [
    item("copy-to", `Copy${count} to…`),
    item("move-to", `Move${count} to…`),
    item("wrap", count ? `Wrap${count} in new folder…` : "Wrap in new folder…"),
  ]);
  const copyPath = group("copy-path", "Copy Path", [
    item("copy-path-full", "Full path"),
    item("copy-path-name", "Name with extension"),
    item("copy-path-stem", "Name without extension"),
  ]);
  const archiveItems = [item("compress", count ? `Compress${count} to zip` : "Compress to zip")];
  if (!entry.isDir && isExtractable(entry.name)) archiveItems.push(item("extract-here", "Extract here"), item("extract-to", "Extract to…"));
  const archive = group("archive", "Archive", archiveItems);

  const musicItems: MenuItem[] = [];
  const m = input.music;
  if (m?.kind === "folder") musicItems.push(item("music-folder", "Play folder"));
  else if (m?.kind === "m3u") musicItems.push(item("music-m3u", "Open in Music Player"));
  else if (m?.kind === "audio") {
    const tracks = m.tracks > 1 ? ` ${m.tracks} tracks` : "";
    musicItems.push(
      item("music-open", "Open in Music Player"),
      item("music-next", `Play Next${tracks}`),
      item("music-queue", `Add${tracks} to Queue`),
      item("music-playlist", `Add${tracks} to Playlist…`),
    );
  }
  const music = group("music", "Music", musicItems);

  const convertItems: MenuItem[] = [];
  if (!entry.isDir && entry.ext === "flac") convertItems.push(item("convert-mp3", "Convert to MP3"));
  if (!entry.isDir && entry.ext === "mp3") convertItems.push(item("edit-id3", "Edit ID3 tags…"));
  if (entry.isDir) convertItems.push(item("convert-folder", "Convert FLACs to MP3"));
  const convert = group("convert", "Convert / Tags", convertItems);

  const bottom: MenuNode[] = [];
  if (input.sharing && entry.isDir) bottom.push(input.shared ? item("remove-share", "Remove Share") : item("share", "Share…"));
  bottom.push(item("permissions", "Permissions…"), item("info", "Info"));

  return sections(top, [...organize, ...copyPath, ...archive, ...music, ...convert], bottom);
}
