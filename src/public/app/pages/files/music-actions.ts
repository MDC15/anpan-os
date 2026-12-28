import { isM3u, isPlayableAudio, useMusicStore } from "../../stores/musicStore";
import type { MenuInput } from "./context-menu-model";
import type { FileEntry } from "./types";

/**
 * The Music Player's part of Files' context menu, for the entry right-clicked and the others
 * checked with it (`targets`, in listing order):
 *
 * - a folder: Play folder, a temporary playlist of its audio files;
 * - an .m3u/.m3u8 file: Open in Music Player, as a temporary playlist of its tracks;
 * - audio files: Open in Music Player (a new temporary playlist of every checked audio file),
 *   Play Next, Add to Queue, Add to Playlist….
 *
 * Opening shows the player over Files, which stays where it is; the queue changes leave it
 * minimized.
 */
export function musicKind(entry: FileEntry, targets: readonly FileEntry[]): MenuInput["music"] {
  if (entry.isDir) return { kind: "folder" };
  if (isM3u(entry.name)) return { kind: "m3u" };
  if (!isPlayableAudio(entry.name)) return null;
  return { kind: "audio", tracks: musicPaths(entry, targets).length };
}

/** The checked audio files, or just the entry when it is not among them. */
function musicPaths(entry: FileEntry, targets: readonly FileEntry[]): string[] {
  const audio = targets.filter(t => !t.isDir && isPlayableAudio(t.name));
  return (audio.some(t => t.path === entry.path) ? audio : [entry]).map(t => t.path);
}

/** Run one of the Music Player's menu items. */
export function runMusicAction(
  id: "music-open" | "music-next" | "music-queue" | "music-playlist" | "music-folder" | "music-m3u",
  entry: FileEntry,
  targets: readonly FileEntry[],
): void {
  const music = useMusicStore.getState;
  switch (id) {
    case "music-folder":
      void music().playFolder(entry.path).then(opened => { if (opened) music().openPanel("playing"); });
      return;
    case "music-m3u":
      void music().openM3u(entry.path).then(opened => { if (opened) music().openPanel("playing"); });
      return;
    case "music-open":
      music().openFiles(musicPaths(entry, targets));
      music().openPanel("playing");
      return;
    case "music-next":     music().playNext(musicPaths(entry, targets)); return;
    case "music-queue":    music().addToQueue(musicPaths(entry, targets)); return;
    case "music-playlist": music().openAddToPlaylist(musicPaths(entry, targets)); return;
  }
}
