import { create } from "zustand";
import { api } from "../lib/api";
import { useToastStore } from "./toastStore";
import { AUDIO_EXTS } from "../pages/files/constants";
import type { AudioMeta } from "../pages/files/AudioMetaPanel";
import {
  EMPTY_QUEUE, append, currentIndex, currentTrack, insertNext, jumpTo, markUnavailable, move,
  nextRepeat, queueOf, removeAt, setShuffle, stepCursor,
} from "../lib/music-queue";
import type { Queue, QueueTrack, RepeatMode } from "../lib/music-queue";

/**
 * The Music Player: what is queued and playing, and the user's saved playlists.
 *
 * Lives for the whole signed-in session, outside any page, so music keeps playing while the
 * user moves around the app. The <audio> element itself belongs to MusicShell, which attaches
 * it here as an {@link AudioEngine}; the store tells it what to do and hears back through the
 * `on…` actions. Without an engine (in tests) the same actions only change state.
 *
 * Where the queue came from is `source`: a **temporary** playlist, made whenever music is
 * opened from Files (the files picked, a folder, an .m3u) and replaced by the next one opened
 * the same way, or a **saved** playlist. "Save as playlist…" turns a temporary one into a saved
 * one. Play Next and Add to Queue change the queue, never a saved playlist; the queue is then
 * marked `modified` until saved back.
 */

/** A saved playlist as listed. */
export interface PlaylistSummary {
  id:         number;
  name:       string;
  trackCount: number;
  createdAt:  string;
  updatedAt:  string;
}

/** A saved playlist with its tracks. */
export interface PlaylistDetail extends PlaylistSummary {
  tracks: { path: string; available: boolean }[];
}

export type MusicSource =
  | { kind: "temp"; name: string | null }
  | { kind: "playlist"; id: number; name: string };

/** What the store asks of the <audio> element. */
export interface AudioEngine {
  /** Load `src`, start at `startAt` seconds, and play at once when `autoplay`. */
  load(src: string, startAt: number, autoplay: boolean): void;
  play(): void;
  pause(): void;
  seek(seconds: number): void;
  setVolume(volume: number, muted: boolean): void;
  /** Stop and unload. */
  stop(): void;
}

let engine: AudioEngine | null = null;

/** Called by MusicShell with its <audio> element's engine, and with null when it goes. */
export function attachAudioEngine(next: AudioEngine | null): void {
  engine = next;
}

/** Where the browser fetches a track: the file route, inline, which serves HTTP Range. */
export function streamUrl(path: string): string {
  return `/api/files/download?path=${encodeURIComponent(path)}&inline=1`;
}

/** Where a track's embedded cover is served. */
/**
 * The embedded cover of `path`. `version` changes the address after the cover was edited, so
 * an image already shown is fetched again instead of kept from the page's image cache.
 */
export function artUrl(path: string, version = 0): string {
  return `/api/files/audio-art?path=${encodeURIComponent(path)}${version ? `&v=${version}` : ""}`;
}

/** The file name of a path, without its folder. */
export function fileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Whether Files should offer the player for this file: audio a browser plays. */
export function isPlayableAudio(name: string): boolean {
  const dot = name.lastIndexOf(".");
  return dot > 0 && AUDIO_EXTS.has(name.slice(dot + 1).toLowerCase());
}

/** Whether this is a playlist file the player can open. */
export function isM3u(name: string): boolean {
  return /\.m3u8?$/i.test(name);
}

const STORAGE_PREFIX = "anpan.music.v1:";
/** Going back within this many seconds of a track's start goes to the previous track. */
const RESTART_THRESHOLD = 3;

/** What is kept in localStorage, per user, so a reload resumes where it was (paused). */
interface Saved {
  queue:    Queue;
  source:   MusicSource | null;
  modified: boolean;
  repeat:   RepeatMode;
  volume:   number;
  muted:    boolean;
  position: number;
}

function storage(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

/** `raw` as a saved state, or null when it is not one (an old shape, a hand edit). */
function parseSaved(raw: string | null): Saved | null {
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as Partial<Saved>;
    const q = s.queue;
    if (!q || !Array.isArray(q.tracks) || !Array.isArray(q.order) || typeof q.cursor !== "number") return null;
    const n = q.tracks.length;
    if (!q.tracks.every(t => t && typeof t.path === "string")) return null;
    if (q.order.length !== n || !q.order.every(i => Number.isInteger(i) && i >= 0 && i < n)) return null;
    if (new Set(q.order).size !== n) return null;
    if (q.cursor < -1 || q.cursor >= n || (n > 0 && q.cursor < 0)) return null;
    const repeat: RepeatMode = s.repeat === "all" || s.repeat === "one" ? s.repeat : "off";
    const volume = typeof s.volume === "number" && s.volume >= 0 && s.volume <= 1 ? s.volume : 1;
    return {
      queue: {
        tracks: q.tracks.map(t => ({ path: t.path, title: typeof t.title === "string" ? t.title : null, ...(t.unavailable ? { unavailable: true } : {}) })),
        order: q.order, cursor: q.cursor, shuffled: q.shuffled === true,
      },
      source: s.source && (s.source.kind === "temp" || (s.source.kind === "playlist" && typeof s.source.id === "number"))
        ? s.source : null,
      modified: s.modified === true,
      repeat, volume,
      muted: s.muted === true,
      position: typeof s.position === "number" && s.position > 0 ? s.position : 0,
    };
  } catch {
    return null;
  }
}

function toTracks(paths: readonly string[]): QueueTrack[] {
  return paths.map(path => ({ path, title: null }));
}

function errorText(error: { value: unknown; status: number } | null, fallback: string): string {
  const v = error?.value as { error?: string } | string | null | undefined;
  if (typeof v === "object" && v?.error) return v.error;
  if (typeof v === "string" && v) return v;
  return error ? `${fallback} (HTTP ${error.status})` : fallback;
}

const toast = (message: string, type: "success" | "error" | "info" = "success") =>
  useToastStore.getState().push(message, type);

/** Whether the queue still holds exactly `paths`, in order. */
const sameQueue = (queue: Queue, paths: readonly string[]): boolean =>
  queue.tracks.length === paths.length && queue.tracks.every((t, i) => t.path === paths[i]);

/** Set when a track was loaded to play, until it does: an error then moves on to the next. */
let autoplayPending = false;
/** Counts pauses, so a check that began before one can tell that playback was since stopped. */
let pauses = 0;
/**
 * Counts sign-outs and owner changes. A request made for one user must not leave its answer
 * in the next one's player, so each captures this first and drops its result if it moved.
 */
let session = 0;
/**
 * Counts the times a new queue was asked for. An open that is slow (a playlist, a folder, an
 * m3u) or a save that is out when another open starts must not act on what came after it.
 */
let openings = 0;
/** The newest tag read begun for each file; an older one that answers later is dropped. */
const metaReads = new Map<string, number>();
/** Counts the times the queue was actually replaced, which a request that came to nothing does not. */
let replaced = 0;
/** Counts the edits made to each saved playlist's tracks, so a read begun before one of its own is known to be out of date. */
const playlistWrites = new Map<number, number>();
const writesTo = (id: number): number => playlistWrites.get(id) ?? 0;
const wrote = (id: number): void => { playlistWrites.set(id, writesTo(id) + 1); };

/** The tabs of the expanded player. */
export type PlayerTab = "playing" | "queue" | "playlists";

export interface MusicState {
  queue:    Queue;
  source:   MusicSource | null;
  /** The queue differs from the saved playlist it came from. */
  modified: boolean;
  repeat:   RepeatMode;
  volume:   number;
  muted:    boolean;
  /** Whether the audio is playing, as the element reports. */
  playing:  boolean;
  position: number;
  duration: number;
  /** Tags of tracks, by path, once read; null when they could not be. */
  meta:     Record<string, AudioMeta | null>;
  /** How many times each file's tags were edited here, for {@link artUrl}'s version. */
  artVersions: Record<string, number>;

  playlists:      PlaylistSummary[];
  playlistsState: "idle" | "loading" | "loaded" | "error";

  /** Whose saved state this is: the signed-in username, or null before restore. */
  owner: string | null;

  saveDialogOpen:     boolean;
  /** Paths waiting for "Add to Playlist…" to pick a playlist; null when not asked. */
  addToPlaylistPaths: string[] | null;

  /** The expanded player is showing (a card in the corner; a sheet on a phone). */
  panelOpen: boolean;
  panelTab:  PlayerTab;

  // ── Opening music ──────────────────────────────────────────────────────────
  /** A new temporary playlist of `paths`, played from `start`. */
  openFiles:   (paths: string[], start?: number, name?: string | null) => void;
  /** A new temporary playlist from an .m3u/.m3u8 file. False when there was nothing to play. */
  openM3u:     (path: string) => Promise<boolean>;
  /** A new temporary playlist of a folder's audio files, by name. False when there were none. */
  playFolder:  (path: string) => Promise<boolean>;
  /** Play a saved playlist from `start`. */
  openPlaylist: (id: number, start?: number) => Promise<void>;
  /**
   * Play `playlist` as it is shown, from `start`, without reading it again: a position the
   * user clicked belongs to the list they saw, which another tab may have reordered since.
   */
  openPlaylistTracks: (playlist: PlaylistDetail, start?: number) => void;
  playNext:    (paths: string[]) => void;
  addToQueue:  (paths: string[]) => void;

  // ── Transport ──────────────────────────────────────────────────────────────
  playAt:      (index: number) => void;
  play:        () => void;
  pause:       () => void;
  toggle:      () => void;
  next:        () => void;
  previous:    () => void;
  seek:        (seconds: number) => void;
  setVolume:   (volume: number) => void;
  toggleMute:  () => void;
  toggleShuffle: () => void;
  cycleRepeat: () => void;

  // ── Queue editing ──────────────────────────────────────────────────────────
  removeFromQueue: (index: number) => void;
  moveInQueue:     (from: number, to: number) => void;
  /** Stop and empty the queue; a temporary playlist is gone. */
  clearQueue:      () => void;

  // ── From the audio element ─────────────────────────────────────────────────
  onPlaying:  (playing: boolean) => void;
  onTime:     (position: number, duration: number) => void;
  onEnded:    () => void;
  /**
   * The element could not load or decode the track. Asks the server why first: a track that
   * is gone, refused or undecodable is marked and (while playing) skipped, but an ended
   * session or a dropped connection only pauses, or every track in the queue would be
   * marked unavailable one after another.
   */
  onError:    () => Promise<void>;

  // ── Saved playlists ────────────────────────────────────────────────────────
  loadPlaylists:    () => Promise<void>;
  fetchPlaylist:    (id: number) => Promise<PlaylistDetail | null>;
  /** Save the queue as a new playlist, which becomes its source. Null, or why it failed. */
  saveQueueAs:      (name: string) => Promise<string | null>;
  /** Write the queue back to the saved playlist it came from. */
  saveQueueToSource: () => Promise<void>;
  createPlaylist:   (name: string, paths: string[]) => Promise<string | null>;
  addToPlaylist:    (id: number, paths: string[]) => Promise<string | null>;
  renamePlaylist:   (id: number, name: string) => Promise<string | null>;
  setPlaylistTracks: (id: number, paths: string[]) => Promise<PlaylistDetail | null>;
  deletePlaylist:   (id: number) => Promise<boolean>;

  loadMeta: (path: string) => Promise<void>;
  /** The tags of `path` changed (edited from the player): read them, and its cover, again. */
  refreshMeta: (path: string) => Promise<void>;

  /**
   * Show the expanded player, on `tab`. Without one it stays on the tab last shown, but with
   * nothing queued it opens on the playlists, the only tab with something to do.
   */
  openPanel:  (tab?: PlayerTab) => void;
  closePanel: () => void;
  setPanelTab: (tab: PlayerTab) => void;

  openSaveDialog:     () => void;
  closeSaveDialog:    () => void;
  openAddToPlaylist:  (paths: string[]) => void;
  closeAddToPlaylist: () => void;

  // ── Session ────────────────────────────────────────────────────────────────
  /** Take up `owner`'s saved state, paused where it was. */
  restore: (owner: string) => void;
  /** Write the state to localStorage for its owner. */
  persist: () => void;
  /** Stop and forget everything here (sign-out); the saved state stays for next time. */
  reset:   () => void;
}

export const useMusicStore = create<MusicState>((set, get) => {
  /** Point the engine at the current track; play it when `autoplay`. */
  function loadCurrent(autoplay: boolean, startAt = 0): void {
    const track = currentTrack(get().queue);
    set({ position: startAt, duration: 0 });
    if (!track) {
      autoplayPending = false;
      engine?.stop();
      set({ playing: false });
      return;
    }
    autoplayPending = autoplay;
    engine?.load(streamUrl(track.path), startAt, autoplay);
    void get().loadMeta(track.path);
  }

  /** Replace the queue with a new temporary or saved one, and start it. */
  function start(queue: Queue, source: MusicSource): void {
    replaced++;
    set({ queue, source, modified: false });
    loadCurrent(true);
  }

  /**
   * `playlist` was just changed on the server by something other than the queue. When the queue
   * came from it, they now agree or differ, and the Save button must say which. The queue itself
   * is not touched: it plays on.
   */
  function differsFrom(playlist: PlaylistDetail): void {
    const source = get().source;
    if (source?.kind !== "playlist" || source.id !== playlist.id) return;
    set({ modified: !sameQueue(get().queue, playlist.tracks.map(t => t.path)) });
  }

  /**
   * Read playlist `id` again, quietly, and mark the queue as differing from it if it no longer
   * holds `paths`. Only while the queue is still the one that was started from them.
   */
  async function reconcile(id: number, paths: readonly string[]): Promise<void> {
    const then = session, mine = replaced, writes = writesTo(id);
    const { data, error } = await api.api.music.playlists({ id: String(id) }).get();
    if (error || !data || then !== session || mine !== replaced || writes !== writesTo(id) || !sameQueue(get().queue, paths)) return;
    differsFrom(data);
  }

  /** The queue changed in a way that makes it differ from its saved playlist. */
  function edited(queue: Queue): void {
    set(s => ({ queue, modified: s.source?.kind === "playlist" ? true : s.modified }));
  }

  return {
    queue: EMPTY_QUEUE,
    source: null,
    modified: false,
    repeat: "off",
    volume: 1,
    muted: false,
    playing: false,
    position: 0,
    duration: 0,
    meta: {},
    artVersions: {},
    playlists: [],
    playlistsState: "idle",
    owner: null,
    saveDialogOpen: false,
    addToPlaylistPaths: null,
    panelOpen: false,
    panelTab: "playing",

    openFiles: (paths, startAt = 0, name = null) => {
      if (paths.length === 0) return;
      openings++;
      start(queueOf(toTracks(paths), startAt, get().queue.shuffled), { kind: "temp", name });
    },

    openM3u: async (path) => {
      const then = session;
      const mine = ++openings;
      const { data, error } = await api.api.music.m3u.get({ query: { path } });
      if (then !== session || mine !== openings) return false;
      if (error || !data) { toast(errorText(error, "Could not read the playlist file"), "error"); return false; }
      if (data.tracks.length === 0) { toast(`${fileName(path)} lists no local tracks`, "info"); return false; }
      const tracks: QueueTrack[] = data.tracks.map(t => ({
        path: t.path, title: t.title, ...(t.available ? {} : { unavailable: true }),
      }));
      const first = Math.max(0, tracks.findIndex(t => !t.unavailable));
      start(queueOf(tracks, first, get().queue.shuffled), { kind: "temp", name: data.name });
      return true;
    },

    playFolder: async (path) => {
      const then = session;
      const mine = ++openings;
      const { data, error } = await api.api.files.list.get({ query: { path } });
      if (then !== session || mine !== openings) return false;
      if (error || !Array.isArray(data)) { toast(errorText(error, "Could not list the folder"), "error"); return false; }
      const files = (data as { name: string; path: string; isDir: boolean }[])
        .filter(e => !e.isDir && !e.name.startsWith(".") && isPlayableAudio(e.name))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
      if (files.length === 0) { toast("No music in this folder", "info"); return false; }
      get().openFiles(files.map(f => f.path), 0, fileName(path) || path);
      return true;
    },

    openPlaylist: async (id, startAt = 0) => {
      const then = session;
      const mine = ++openings;
      const p = await get().fetchPlaylist(id);
      if (!p || then !== session || mine !== openings) return;
      get().openPlaylistTracks(p, startAt);
    },

    openPlaylistTracks: (p, startAt = 0) => {
      openings++;
      if (p.tracks.length === 0) { toast(`"${p.name}" is empty`, "info"); return; }
      const tracks: QueueTrack[] = p.tracks.map(t => ({
        path: t.path, title: null, ...(t.available ? {} : { unavailable: true }),
      }));
      let first = startAt;
      if (tracks[first]?.unavailable) first = Math.max(0, tracks.findIndex(t => !t.unavailable));
      start(queueOf(tracks, first, get().queue.shuffled), { kind: "playlist", id: p.id, name: p.name });
      // What plays is the list that was shown; the saved one may differ by now. Not a reason to
      // change what plays, but the queue then does not match its playlist, and Save must say so.
      void reconcile(p.id, p.tracks.map(t => t.path));
    },

    playNext: (paths) => {
      if (paths.length === 0) return;
      const wasEmpty = get().queue.tracks.length === 0;
      edited(insertNext(get().queue, toTracks(paths)));
      if (wasEmpty) {
        set({ source: { kind: "temp", name: null }, modified: false });
        loadCurrent(false);
      }
      toast(paths.length === 1 ? `${fileName(paths[0]!)} plays next` : `${paths.length} tracks play next`);
    },

    addToQueue: (paths) => {
      if (paths.length === 0) return;
      const wasEmpty = get().queue.tracks.length === 0;
      const queue = append(get().queue, toTracks(paths));
      if (wasEmpty) {
        set({ queue: { ...queue, cursor: 0 }, source: { kind: "temp", name: null }, modified: false });
        loadCurrent(false);
      } else {
        edited(queue);
      }
      toast(paths.length === 1 ? `${fileName(paths[0]!)} added to the queue` : `${paths.length} tracks added to the queue`);
    },

    playAt: (index) => {
      const queue = jumpTo(get().queue, index);
      if (queue === get().queue && currentIndex(queue) !== index) return;
      set({ queue });
      loadCurrent(true);
    },

    play: () => {
      if (!currentTrack(get().queue)) return;
      autoplayPending = true;
      engine?.play();
    },
    pause: () => {
      pauses++;
      autoplayPending = false;
      engine?.pause();
    },
    toggle: () => { if (get().playing) get().pause(); else get().play(); },

    next: () => {
      const { queue, repeat } = get();
      const cursor = stepCursor(queue, 1, repeat === "one" ? "all" : repeat);
      if (cursor === null) return;
      set({ queue: { ...queue, cursor } });
      loadCurrent(get().playing || autoplayPending);
    },

    previous: () => {
      const { queue, repeat, position } = get();
      if (position > RESTART_THRESHOLD) { get().seek(0); return; }
      const cursor = stepCursor(queue, -1, repeat === "one" ? "all" : repeat);
      if (cursor === null) { get().seek(0); return; }
      set({ queue: { ...queue, cursor } });
      loadCurrent(get().playing || autoplayPending);
    },

    seek: (seconds) => {
      const s = Math.max(0, seconds);
      set({ position: s });
      engine?.seek(s);
    },

    setVolume: (volume) => {
      const v = Math.min(1, Math.max(0, volume));
      set({ volume: v, muted: v === 0 ? get().muted : false });
      engine?.setVolume(v, get().muted);
    },
    toggleMute: () => {
      set(s => ({ muted: !s.muted }));
      engine?.setVolume(get().volume, get().muted);
    },
    toggleShuffle: () => set(s => ({ queue: setShuffle(s.queue, !s.queue.shuffled) })),
    cycleRepeat:   () => set(s => ({ repeat: nextRepeat(s.repeat) })),

    removeFromQueue: (index) => {
      const before = get().queue;
      const wasCurrent = currentIndex(before) === index;
      const queue = removeAt(before, index);
      if (queue === before) return;
      edited(queue);
      if (queue.tracks.length === 0) { get().clearQueue(); return; }
      if (wasCurrent) loadCurrent(get().playing);
    },

    moveInQueue: (from, to) => {
      const queue = move(get().queue, from, to);
      if (queue !== get().queue) edited(queue);
    },

    clearQueue: () => {
      replaced++;
      openings++; // an open still out must not bring the queue back
      autoplayPending = false;
      engine?.stop();
      set({ queue: { ...EMPTY_QUEUE, shuffled: get().queue.shuffled }, source: null, modified: false, playing: false, position: 0, duration: 0 });
    },

    onPlaying: (playing) => {
      if (playing) autoplayPending = false;
      set({ playing });
    },
    onTime: (position, duration) => set({ position, duration: Number.isFinite(duration) ? duration : 0 }),

    onEnded: () => {
      const { queue, repeat } = get();
      if (repeat === "one") { get().seek(0); autoplayPending = true; engine?.play(); return; }
      const cursor = stepCursor(queue, 1, repeat);
      if (cursor === null) {
        // The end of the queue: back to its start, paused, so Play plays it again.
        const firstPlayable = stepCursor({ ...queue, cursor: -1 }, 1, "off");
        set({ queue: { ...queue, cursor: firstPlayable ?? queue.cursor }, playing: false });
        loadCurrent(false);
        return;
      }
      set({ queue: { ...queue, cursor } });
      loadCurrent(true);
    },

    onError: async () => {
      const failed = currentTrack(get().queue);
      if (!failed) return;
      // Wanted if playback was about to start or was going on; a pause during the check
      // below withdraws it, and a failure while paused never had it.
      const wanted = autoplayPending || get().playing;
      const pausedAt = pauses;
      let status: number;
      try {
        const res = await fetch(streamUrl(failed.path), { headers: { range: "bytes=0-0" } });
        status = res.status;
        await res.body?.cancel();
      } catch {
        status = 0;
      }
      // Moved on meanwhile: this answer is about a track no longer current.
      if (currentTrack(get().queue) !== failed) return;
      if (status === 0 || status === 401) {
        autoplayPending = false;
        set({ playing: false });
        toast(status === 401 ? "Signed out — sign in again to keep listening" : "Cannot reach anpan-os — playback paused", "error");
        return;
      }
      const { queue, repeat } = get();
      const index = currentIndex(queue);
      autoplayPending = wanted && pausedAt === pauses;
      const marked = markUnavailable(queue, index);
      set({ queue: marked, playing: false });
      if (!autoplayPending) return;
      toast(`Cannot play ${fileName(queue.tracks[index]!.path)} — skipped`, "error");
      const cursor = stepCursor(marked, 1, repeat === "one" ? "all" : repeat);
      if (cursor === null) { autoplayPending = false; return; }
      set({ queue: { ...marked, cursor } });
      loadCurrent(true);
    },

    loadPlaylists: async () => {
      const then = session;
      set(s => ({ playlistsState: s.playlistsState === "loaded" ? "loaded" : "loading" }));
      const { data, error } = await api.api.music.playlists.get();
      if (then !== session) return;
      if (error || !data) { set({ playlistsState: "error" }); return; }
      set({ playlists: data.playlists, playlistsState: "loaded" });
    },

    fetchPlaylist: async (id) => {
      const then = session;
      const { data, error } = await api.api.music.playlists({ id: String(id) }).get();
      if (then !== session) return null;
      if (error || !data) { toast(errorText(error, "Could not open the playlist"), "error"); return null; }
      return data;
    },

    saveQueueAs: async (name) => {
      const then = session;
      const mine = replaced;
      const paths = get().queue.tracks.map(t => t.path);
      const { data, error } = await api.api.music.playlists.post({ name, paths });
      if (then !== session) return null;
      if (error || !data) return errorText(error, "Could not save the playlist");
      // Only the queue that was sent, as it was sent, is the saved playlist: one edited
      // meanwhile stays unsaved so a later Save writes what is in it now, and one replaced
      // (even by the same tracks) is not this one.
      if (mine === replaced && sameQueue(get().queue, paths)) set({ source: { kind: "playlist", id: data.id, name: data.name }, modified: false });
      toast(`Saved as "${data.name}"`);
      void get().loadPlaylists();
      return null;
    },

    saveQueueToSource: async () => {
      const source = get().source;
      if (source?.kind !== "playlist") return;
      const then = session;
      const mine = replaced;
      const before = writesTo(source.id);
      const paths = get().queue.tracks.map(t => t.path);
      const { error } = await api.api.music.playlists({ id: String(source.id) }).patch({ paths });
      if (then !== session) return;
      if (error) { toast(errorText(error, "Could not save the playlist"), "error"); return; }
      // Another edit of this playlist answered while this one was out: which was committed
      // last is not known from the order of the answers, so the queue is not called saved.
      const alone = before === writesTo(source.id);
      wrote(source.id);
      const now = get().source;
      if (alone && mine === replaced && now?.kind === "playlist" && now.id === source.id && sameQueue(get().queue, paths)) set({ modified: false });
      toast(`Saved "${source.name}"`);
      void get().loadPlaylists();
    },

    createPlaylist: async (name, paths) => {
      const then = session;
      const { data, error } = await api.api.music.playlists.post({ name, paths });
      if (then !== session) return null;
      if (error || !data) return errorText(error, "Could not create the playlist");
      toast(`Created "${data.name}"`);
      void get().loadPlaylists();
      return null;
    },

    addToPlaylist: async (id, paths) => {
      const then = session;
      const { data, error } = await api.api.music.playlists({ id: String(id) }).tracks.post({ paths });
      if (then !== session) return null;
      if (error || !data) return errorText(error, "Could not add to the playlist");
      wrote(id);
      differsFrom(data);
      toast(`${paths.length === 1 ? "1 track" : `${paths.length} tracks`} added to "${data.name}"`);
      void get().loadPlaylists();
      return null;
    },

    renamePlaylist: async (id, name) => {
      const then = session;
      const { data, error } = await api.api.music.playlists({ id: String(id) }).patch({ name });
      if (then !== session) return null;
      if (error || !data) return errorText(error, "Could not rename the playlist");
      const source = get().source;
      if (source?.kind === "playlist" && source.id === id) set({ source: { ...source, name: data.name } });
      void get().loadPlaylists();
      return null;
    },

    setPlaylistTracks: async (id, paths) => {
      const then = session;
      const { data, error } = await api.api.music.playlists({ id: String(id) }).patch({ paths });
      if (then !== session) return null;
      if (error || !data) { toast(errorText(error, "Could not save the playlist"), "error"); return null; }
      wrote(id);
      differsFrom(data);
      void get().loadPlaylists();
      return data;
    },

    deletePlaylist: async (id) => {
      const then = session;
      const { error } = await api.api.music.playlists({ id: String(id) }).delete();
      if (then !== session) return false;
      if (error) { toast(errorText(error, "Could not delete the playlist"), "error"); return false; }
      const source = get().source;
      // The queue plays on, now unsaved.
      if (source?.kind === "playlist" && source.id === id) set({ source: { kind: "temp", name: source.name }, modified: false });
      set(s => ({ playlists: s.playlists.filter(p => p.id !== id) }));
      return true;
    },

    loadMeta: async (path) => {
      if (path in get().meta) return;
      set(s => ({ meta: { ...s.meta, [path]: null } }));
      const then = session;
      const mine = (metaReads.get(path) ?? 0) + 1;
      metaReads.set(path, mine);
      const { data, error } = await api.api.files["audio-meta"].get({ query: { path } });
      if (then !== session || mine !== metaReads.get(path) || error || !data) return;
      set(s => ({ meta: { ...s.meta, [path]: data as AudioMeta } }));
    },

    openPanel: (tab) => set(s => ({
      panelOpen: true,
      panelTab: tab ?? (s.queue.tracks.length === 0 ? "playlists" : s.panelTab),
    })),
    closePanel:  () => set({ panelOpen: false }),
    setPanelTab: (tab) => set({ panelTab: tab }),

    refreshMeta: async (path) => {
      set(s => {
        const { [path]: _stale, ...meta } = s.meta;
        return { meta, artVersions: { ...s.artVersions, [path]: (s.artVersions[path] ?? 0) + 1 } };
      });
      await get().loadMeta(path);
    },

    openSaveDialog:     () => set({ saveDialogOpen: true }),
    closeSaveDialog:    () => set({ saveDialogOpen: false }),
    openAddToPlaylist:  (paths) => { if (paths.length) set({ addToPlaylistPaths: paths }); },
    closeAddToPlaylist: () => set({ addToPlaylistPaths: null }),

    restore: (owner) => {
      if (get().owner === owner) return;
      session++;
      const saved = parseSaved(storage()?.getItem(STORAGE_PREFIX + owner) ?? null);
      set({ owner });
      if (!saved) return;
      set({
        queue: saved.queue, source: saved.source, modified: saved.modified,
        repeat: saved.repeat, volume: saved.volume, muted: saved.muted,
      });
      engine?.setVolume(saved.volume, saved.muted);
      loadCurrent(false, saved.position);
    },

    persist: () => {
      const s = get();
      if (!s.owner) return;
      const saved: Saved = {
        queue: s.queue, source: s.source, modified: s.modified,
        repeat: s.repeat, volume: s.volume, muted: s.muted, position: s.position,
      };
      try { storage()?.setItem(STORAGE_PREFIX + s.owner, JSON.stringify(saved)); } catch { /* full or disabled */ }
    },

    reset: () => {
      session++;
      autoplayPending = false;
      engine?.stop();
      set({
        queue: EMPTY_QUEUE, source: null, modified: false, repeat: "off", volume: 1, muted: false,
        playing: false, position: 0, duration: 0, meta: {}, artVersions: {}, playlists: [], playlistsState: "idle",
        owner: null, saveDialogOpen: false, addToPlaylistPaths: null, panelOpen: false, panelTab: "playing",
      });
    },
  };
});
