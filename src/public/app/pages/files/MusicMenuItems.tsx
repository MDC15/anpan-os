import { ListEnd, ListPlus, ListStart, Music } from "lucide-react";
import { CtxItem, CtxSep } from "./ContextMenu";
import type { FileEntry } from "./types";
import { isM3u, isPlayableAudio, useMusicStore } from "../../stores/musicStore";

/**
 * The Music Player's entries in Files' context menu, for the entry right-clicked and the
 * others checked with it (`targets`, in listing order).
 *
 * - Audio files: Open in Music Player (a new temporary playlist of every checked audio file),
 *   Play Next, Add to Queue, Add to Playlist….
 * - An .m3u/.m3u8 file: Open in Music Player, as a temporary playlist of its tracks.
 * - A folder: Play folder, a temporary playlist of its audio files.
 *
 * Renders nothing for other entries. Opening navigates to the player; the queue changes
 * stay in Files, since the player keeps playing whichever page is shown.
 */
export function MusicMenuItems({ entry, targets, onClose, onNavigate }: {
  entry: FileEntry;
  targets: readonly FileEntry[];
  onClose: () => void;
  onNavigate: (path: string) => void;
}) {
  const music = useMusicStore.getState;

  if (entry.isDir) {
    return (
      <>
        <CtxItem label="Play folder" icon={<Music size={14} />} onClick={() => {
          onClose();
          void music().playFolder(entry.path).then(opened => { if (opened) onNavigate("/music"); });
        }} />
        <CtxSep />
      </>
    );
  }

  if (isM3u(entry.name)) {
    return (
      <>
        <CtxItem label="Open in Music Player" icon={<Music size={14} />} onClick={() => {
          onClose();
          void music().openM3u(entry.path).then(opened => { if (opened) onNavigate("/music"); });
        }} />
        <CtxSep />
      </>
    );
  }

  if (!isPlayableAudio(entry.name)) return null;
  // The checked audio files, or just this one when it is not among them.
  const audio = targets.filter(t => !t.isDir && isPlayableAudio(t.name));
  const paths = (audio.some(t => t.path === entry.path) ? audio : [entry]).map(t => t.path);
  const count = paths.length > 1 ? ` ${paths.length} tracks` : "";

  return (
    <>
      <CtxItem label="Open in Music Player" icon={<Music size={14} />} onClick={() => {
        onClose();
        music().openFiles(paths);
        onNavigate("/music");
      }} />
      <CtxItem label={`Play Next${count}`} icon={<ListStart size={14} />} onClick={() => { onClose(); music().playNext(paths); }} />
      <CtxItem label={`Add${count} to Queue`} icon={<ListEnd size={14} />} onClick={() => { onClose(); music().addToQueue(paths); }} />
      <CtxItem label={`Add${count} to Playlist…`} icon={<ListPlus size={14} />} onClick={() => { onClose(); music().openAddToPlaylist(paths); }} />
      <CtxSep />
    </>
  );
}
