import { useEffect, useRef, useState } from "react";
import {
  ChevronDown, ChevronUp, ListMusic, Pencil, Play, Plus, Save, Trash2, X, FolderOpen,
} from "lucide-react";
import { useRouter } from "../router";
import { TopBar } from "./home/TopBar";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { useStacksStore } from "../stores/stacksStore";
import { useFileStore } from "../stores/fileStore";
import { useMusicStore, fileName } from "../stores/musicStore";
import type { PlaylistDetail, PlaylistSummary } from "../stores/musicStore";
import { currentIndex } from "../lib/music-queue";
import { CoverArt, SeekBar, TransportButtons, VolumeControl, trackLabel, useNowPlaying } from "./music/PlayerControls";
import { PlaylistNameDialog } from "./music/PlaylistDialogs";

const PANEL = "bg-gray-900 border border-gray-800 rounded-2xl";
const SMALL_BTN = "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs transition-colors disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-amber-500";
const ROW_ICON = "inline-flex items-center justify-center w-7 h-7 pointer-coarse:w-10 pointer-coarse:h-10 rounded-md text-gray-500 hover:text-white hover:bg-gray-800 disabled:opacity-30 disabled:hover:bg-transparent focus-visible:outline-2 focus-visible:outline-amber-500";

/** The folder of a path, for "Show in Files". */
function folderOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i <= 0 ? "/" : path.slice(0, i);
}

/**
 * The Music Player page: what is playing, the queue, and the saved playlists.
 *
 * Opened with nothing queued (from Home, or the menu) it is a place to manage and start
 * playlists. Music opened from Files arrives here as a temporary playlist, already playing;
 * playback itself lives in the app shell (MusicShell), so leaving this page does not stop it.
 */
export function MusicPlayerPage({ onNavigate }: { onNavigate: (path: string) => void }) {
  const { path } = useRouter();
  const version = useStacksStore(s => s.version);
  // The top bar's version comes from the stacks store, which only loads it on initialize.
  useEffect(() => { useStacksStore.getState().initialize(); }, []);
  useEffect(() => { void useMusicStore.getState().loadPlaylists(); }, []);

  const showInFiles = (file: string) => {
    useFileStore.getState().setPendingPath(folderOf(file));
    onNavigate("/files");
  };

  return (
    <div className="flex flex-col h-app bg-gray-950 text-white overflow-hidden">
      <TopBar version={version} onNavigate={onNavigate} currentPath={path} showUpdates={false} />
      <main className="flex-1 min-h-0 overflow-y-auto px-4 py-6 sm:px-6">
        <h1 className="sr-only">Music Player</h1>
        <div className="grid gap-5 items-start lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] xl:grid-cols-[22rem_minmax(0,1fr)_minmax(0,1fr)]">
          <NowPlaying onShowInFiles={showInFiles} />
          <QueuePanel />
          <PlaylistsPanel />
        </div>
      </main>
    </div>
  );
}

function NowPlaying({ onShowInFiles }: { onShowInFiles: (path: string) => void }) {
  const { track, meta } = useNowPlaying();
  return (
    <section aria-label="Now playing" className={`${PANEL} p-5 flex flex-col items-center gap-4 lg:col-span-2 xl:col-span-1`}>
      <CoverArt path={track?.path ?? null} hasArt={meta?.hasArt ?? false} className="w-48 h-48 sm:w-56 sm:h-56 rounded-xl shadow-2xl" />
      {track ? (
        <div className="text-center min-w-0 w-full">
          <p className={`text-lg font-semibold truncate ${track.unavailable ? "text-gray-500 line-through" : "text-white"}`} title={track.path}>
            {trackLabel(track, meta?.title)}
          </p>
          <p className="text-sm text-gray-400 truncate">{[meta?.artist, meta?.album].filter(Boolean).join(" · ") || "\u00a0"}</p>
          {track.unavailable && <p className="text-xs text-red-400 mt-1">This file cannot be played (missing, moved, or unsupported).</p>}
          <button type="button" onClick={() => onShowInFiles(track.path)} className={`${SMALL_BTN} mt-2 text-gray-500 hover:text-white hover:bg-gray-800`}>
            <FolderOpen size={12} aria-hidden="true" /> Show in Files
          </button>
        </div>
      ) : (
        <div className="text-center">
          <p className="text-sm text-gray-300">Nothing playing</p>
          <p className="text-xs text-gray-500 mt-1 max-w-xs">
            Play one of your playlists, or open music from Files: right-click audio files and choose “Open in Music Player”.
          </p>
        </div>
      )}
      <div className="w-full max-w-md"><SeekBar /></div>
      <TransportButtons large />
      <VolumeControl />
    </section>
  );
}

function QueuePanel() {
  const queue = useMusicStore(s => s.queue);
  const source = useMusicStore(s => s.source);
  const modified = useMusicStore(s => s.modified);
  const meta = useMusicStore(s => s.meta);
  const playing = useMusicStore(s => s.playing);
  const { playAt, removeFromQueue, moveInQueue, clearQueue, openSaveDialog, saveQueueToSource } = useMusicStore.getState();
  const cur = currentIndex(queue);
  const n = queue.tracks.length;

  const heading = !source ? "Queue"
    : source.kind === "playlist" ? source.name
    : source.name ? `Temporary playlist · ${source.name}` : "Temporary playlist";

  return (
    <section aria-labelledby="queue-heading" className={`${PANEL} p-4 min-w-0`}>
      <h2 id="queue-heading" className="text-sm font-semibold text-gray-200 truncate" title={heading}>{heading}</h2>
      <div className="flex items-center gap-1 flex-wrap mt-1 mb-3">
        <p className="text-xs text-gray-500 mr-auto">
          {n} {n === 1 ? "track" : "tracks"}
          {source?.kind === "playlist" && modified && <span className="ml-2 text-amber-400">· modified</span>}
        </p>
        {source?.kind === "playlist" && modified && (
          <button type="button" onClick={() => void saveQueueToSource()} className={`${SMALL_BTN} bg-amber-500 text-black hover:bg-amber-400`}>
            <Save size={12} aria-hidden="true" /> Save
          </button>
        )}
        <button type="button" onClick={openSaveDialog} disabled={n === 0} className={`${SMALL_BTN} text-gray-300 hover:text-white hover:bg-gray-800`}>
          <Plus size={12} aria-hidden="true" /> Save as playlist…
        </button>
        <button type="button" onClick={clearQueue} disabled={n === 0} className={`${SMALL_BTN} text-gray-500 hover:text-white hover:bg-gray-800`}>
          <X size={12} aria-hidden="true" /> Clear
        </button>
      </div>
      {source?.kind === "temp" && (
        <p className="text-xs text-gray-500 mb-3">
          Not saved: opening other music from Files replaces it. Save it as a playlist to keep it.
        </p>
      )}
      {n === 0 ? (
        <p className="text-sm text-gray-500 py-6 text-center">The queue is empty.</p>
      ) : (
        <ol className="space-y-0.5 max-h-[60vh] overflow-y-auto pr-1">
          {queue.tracks.map((t, i) => {
            const isCurrent = i === cur;
            const label = trackLabel(t, meta[t.path]?.title);
            return (
              <li key={`${i}-${t.path}`}
                className={`group flex items-center gap-1 rounded-lg pl-2 ${isCurrent ? "bg-amber-500/10" : "hover:bg-gray-800/60"}`}
                aria-current={isCurrent ? "true" : undefined}>
                <button type="button" onClick={() => playAt(i)} disabled={t.unavailable}
                  title={t.path}
                  aria-label={`Play ${label}${t.unavailable ? " (unavailable)" : ""}`}
                  className="flex-1 min-w-0 flex items-center gap-2 py-1.5 text-left rounded focus-visible:outline-2 focus-visible:outline-amber-500 disabled:cursor-not-allowed">
                  <span className="w-6 text-right text-xs tabular-nums text-gray-600 shrink-0" aria-hidden="true">
                    {isCurrent && playing ? "▶" : i + 1}
                  </span>
                  <span className={`truncate text-sm ${t.unavailable ? "text-gray-600 line-through" : isCurrent ? "text-amber-300" : "text-gray-200"}`}>{label}</span>
                  {t.unavailable && <span className="text-[10px] text-red-400 shrink-0">unavailable</span>}
                </button>
                <button type="button" onClick={() => moveInQueue(i, i - 1)} disabled={i === 0} aria-label={`Move ${label} up`} title="Move up" className={ROW_ICON}>
                  <ChevronUp size={14} aria-hidden="true" />
                </button>
                <button type="button" onClick={() => moveInQueue(i, i + 1)} disabled={i === n - 1} aria-label={`Move ${label} down`} title="Move down" className={ROW_ICON}>
                  <ChevronDown size={14} aria-hidden="true" />
                </button>
                <button type="button" onClick={() => removeFromQueue(i)} aria-label={`Remove ${label} from the queue`} title="Remove" className={ROW_ICON}>
                  <X size={14} aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

function PlaylistsPanel() {
  const playlists = useMusicStore(s => s.playlists);
  const state = useMusicStore(s => s.playlistsState);
  const [creating, setCreating] = useState(false);
  const [openId, setOpenId] = useState<number | null>(null);

  return (
    <section aria-labelledby="playlists-heading" className={`${PANEL} p-4 min-w-0`}>
      <div className="flex items-center gap-2 mb-3">
        <h2 id="playlists-heading" className="text-sm font-semibold text-gray-200 flex-1">Playlists</h2>
        <button type="button" onClick={() => setCreating(true)} className={`${SMALL_BTN} text-gray-300 hover:text-white hover:bg-gray-800`}>
          <Plus size={12} aria-hidden="true" /> New playlist
        </button>
      </div>
      {state === "error" && <p role="alert" className="text-sm text-red-400">Could not load the playlists.</p>}
      {state === "loaded" && playlists.length === 0 && (
        <p className="text-sm text-gray-500 py-6 text-center max-w-sm mx-auto">
          No playlists yet. Save what is playing with “Save as playlist…”, or add files to one from Files.
        </p>
      )}
      <ul className="space-y-1">
        {playlists.map(p => (
          <PlaylistRow key={p.id} playlist={p} expanded={openId === p.id}
            onToggle={() => setOpenId(id => (id === p.id ? null : p.id))} />
        ))}
      </ul>
      <PlaylistNameDialog
        open={creating}
        title="New playlist"
        initialName=""
        submitLabel="Create"
        onSubmit={name => useMusicStore.getState().createPlaylist(name, [])}
        onClose={() => setCreating(false)}
      />
    </section>
  );
}

function PlaylistRow({ playlist, expanded, onToggle }: { playlist: PlaylistSummary; expanded: boolean; onToggle: () => void }) {
  const source = useMusicStore(s => s.source);
  const isSource = source?.kind === "playlist" && source.id === playlist.id;
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const detailsId = `playlist-${playlist.id}-tracks`;
  const { openPlaylist, renamePlaylist, deletePlaylist } = useMusicStore.getState();

  return (
    <li className={`rounded-lg ${expanded ? "bg-gray-800/40" : ""}`}>
      <div className="flex items-center gap-1 pl-1">
        <button type="button" onClick={() => void openPlaylist(playlist.id)} disabled={playlist.trackCount === 0}
          aria-label={`Play ${playlist.name}`} title="Play"
          className="inline-flex items-center justify-center w-8 h-8 pointer-coarse:w-10 pointer-coarse:h-10 rounded-full text-amber-400 hover:bg-amber-500/15 disabled:opacity-30 focus-visible:outline-2 focus-visible:outline-amber-500">
          <Play size={14} aria-hidden="true" />
        </button>
        <button type="button" onClick={onToggle} aria-expanded={expanded} aria-controls={detailsId}
          className="flex-1 min-w-0 flex items-center gap-2 py-2 text-left rounded focus-visible:outline-2 focus-visible:outline-amber-500">
          <ListMusic size={14} className="text-gray-500 shrink-0" aria-hidden="true" />
          <span className={`truncate text-sm ${isSource ? "text-amber-300" : "text-gray-200"}`}>{playlist.name}</span>
          <span className="text-xs text-gray-500 tabular-nums shrink-0">{playlist.trackCount}</span>
          <ChevronDown size={14} className={`ml-auto text-gray-500 shrink-0 transition-transform ${expanded ? "rotate-180" : ""}`} aria-hidden="true" />
        </button>
        <button type="button" onClick={() => setRenaming(true)} aria-label={`Rename ${playlist.name}`} title="Rename" className={ROW_ICON}>
          <Pencil size={13} aria-hidden="true" />
        </button>
        <button type="button" onClick={() => setDeleting(true)} aria-label={`Delete ${playlist.name}`} title="Delete" className={`${ROW_ICON} hover:text-red-400`}>
          <Trash2 size={13} aria-hidden="true" />
        </button>
      </div>
      {expanded && <PlaylistTracks id={detailsId} playlistId={playlist.id} updatedAt={playlist.updatedAt} />}
      <PlaylistNameDialog
        open={renaming}
        title="Rename playlist"
        initialName={playlist.name}
        submitLabel="Rename"
        onSubmit={name => renamePlaylist(playlist.id, name)}
        onClose={() => setRenaming(false)}
      />
      <ConfirmDialog
        open={deleting}
        title="Delete playlist?"
        message={`Delete "${playlist.name}"? The music files are not touched.`}
        confirmLabel="Delete"
        danger
        onConfirm={() => { setDeleting(false); void deletePlaylist(playlist.id); }}
        onCancel={() => setDeleting(false)}
      />
    </li>
  );
}

/** A saved playlist's tracks, editable in place: each change is saved at once. */
function PlaylistTracks({ id, playlistId, updatedAt }: { id: string; playlistId: number; updatedAt: string }) {
  const [detail, setDetail] = useState<PlaylistDetail | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const { fetchPlaylist, setPlaylistTracks, openPlaylist } = useMusicStore.getState();
  /**
   * Shared by the reads and the edits of this list: whichever started last owns it. A read
   * that began before an edit would otherwise bring back the tracks the edit removed, and
   * the next edit would save them again.
   */
  const latest = useRef(0);
  /** An edit is being saved: its answer is the newest state there is, so no read runs beside it. */
  const saving = useRef(false);

  // Read again when the playlist changes elsewhere (tracks added from Files, a rename).
  useEffect(() => {
    if (saving.current) return;
    const mine = ++latest.current;
    setFailed(false);
    void fetchPlaylist(playlistId).then(d => {
      if (mine !== latest.current) return;
      if (d) setDetail(d); else setFailed(true);
    });
  }, [playlistId, updatedAt, attempt, fetchPlaylist]);

  if (!detail && failed) {
    return (
      <p id={id} className="px-3 pb-3 text-xs text-red-400">
        Could not load this playlist.{" "}
        <button type="button" onClick={() => setAttempt(n => n + 1)} className="underline hover:text-red-300 focus-visible:outline-2 focus-visible:outline-amber-500">Try again</button>
      </p>
    );
  }
  if (!detail) return <p id={id} className="px-3 pb-3 text-xs text-gray-500">Loading…</p>;
  if (detail.tracks.length === 0) {
    return <p id={id} className="px-3 pb-3 text-xs text-gray-500">Empty. Add music from Files: right-click audio files and choose “Add to Playlist…”.</p>;
  }

  const save = async (paths: string[]) => {
    // Reads begun before this are out of date from here on, and none starts until it is done.
    latest.current++;
    saving.current = true;
    setBusy(true);
    const updated = await setPlaylistTracks(playlistId, paths);
    saving.current = false;
    setBusy(false);
    if (updated) {
      // What the server answered is the list now; a read already out would show an older one.
      latest.current++;
      setDetail(updated);
    }
  };
  const paths = detail.tracks.map(t => t.path);
  const without = (i: number) => paths.filter((_, j) => j !== i);
  const swapped = (i: number, j: number) => { const p = [...paths]; [p[i], p[j]] = [p[j]!, p[i]!]; return p; };
  const n = paths.length;

  return (
    <ol id={id} className="px-2 pb-2 space-y-0.5 max-h-80 overflow-y-auto">
      {detail.tracks.map((t, i) => {
        const label = fileName(t.path).replace(/\.[^.]+$/, "");
        return (
          <li key={`${i}-${t.path}`} className="flex items-center gap-1 rounded-md hover:bg-gray-800/60">
            <button type="button" onClick={() => void openPlaylist(playlistId, i)} disabled={!t.available}
              title={t.path} aria-label={`Play ${label}${t.available ? "" : " (unavailable)"}`}
              className="flex-1 min-w-0 flex items-center gap-2 py-1 pl-2 text-left rounded focus-visible:outline-2 focus-visible:outline-amber-500 disabled:cursor-not-allowed">
              <span className="w-5 text-right text-[11px] tabular-nums text-gray-600 shrink-0" aria-hidden="true">{i + 1}</span>
              <span className={`truncate text-xs ${t.available ? "text-gray-300" : "text-gray-600 line-through"}`}>{label}</span>
              {!t.available && <span className="text-[10px] text-red-400 shrink-0">unavailable</span>}
            </button>
            <button type="button" disabled={busy || i === 0} onClick={() => void save(swapped(i, i - 1))} aria-label={`Move ${label} up`} title="Move up" className={ROW_ICON}>
              <ChevronUp size={13} aria-hidden="true" />
            </button>
            <button type="button" disabled={busy || i === n - 1} onClick={() => void save(swapped(i, i + 1))} aria-label={`Move ${label} down`} title="Move down" className={ROW_ICON}>
              <ChevronDown size={13} aria-hidden="true" />
            </button>
            <button type="button" disabled={busy} onClick={() => void save(without(i))} aria-label={`Remove ${label} from the playlist`} title="Remove" className={ROW_ICON}>
              <X size={13} aria-hidden="true" />
            </button>
          </li>
        );
      })}
    </ol>
  );
}
