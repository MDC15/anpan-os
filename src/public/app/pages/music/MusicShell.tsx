import { useEffect, useRef } from "react";
import { ChevronUp, ChevronDown, X } from "lucide-react";
import { useRouter } from "../../router";
import { useAuthStore } from "../../stores/authStore";
import { attachAudioEngine, artUrl, useMusicStore } from "../../stores/musicStore";
import type { AudioEngine } from "../../stores/musicStore";
import { CoverArt, SeekBar, TransportButtons, VolumeControl, formatTime, trackLabel, useNowPlaying } from "./PlayerControls";
import { AddToPlaylistDialog, SaveQueueDialog } from "./PlaylistDialogs";
import { PLAYER_PANEL_ID, PlayerPanel, sheetClosed } from "./PlayerPanel";
import { useFileStore } from "../../stores/fileStore";

/** Height of the mini-player bar; pages leave this much room at the bottom while it shows. */
const BAR_HEIGHT = "4rem";
/** How often, at most, the player's state is written to localStorage. */
const PERSIST_EVERY_MS = 2000;

/** An {@link AudioEngine} over one <audio> element. */
function engineFor(audio: HTMLAudioElement): AudioEngine {
  /** The wait for a track's duration before seeking to where it resumes, if one is pending. */
  let resume: (() => void) | null = null;
  const cancelResume = () => {
    if (resume) audio.removeEventListener("loadedmetadata", resume);
    resume = null;
  };
  return {
    load(src, startAt, autoplay) {
      // A track chosen before the last one's duration arrived must not inherit its position.
      cancelResume();
      audio.src = src;
      if (startAt > 0) {
        // The position can only be set once the browser knows the duration.
        resume = () => {
          resume = null;
          if (Number.isFinite(audio.duration)) audio.currentTime = Math.min(startAt, audio.duration);
        };
        audio.addEventListener("loadedmetadata", resume, { once: true });
      }
      if (autoplay) this.play();
    },
    play() {
      // A rejected play is either superseded by the next load (AbortError) or refused by the
      // browser's autoplay rule; either way the pause event has said what the state is.
      audio.play().catch(() => undefined);
    },
    pause() { audio.pause(); },
    seek(seconds) { if (Number.isFinite(audio.duration)) audio.currentTime = Math.min(seconds, audio.duration); else audio.currentTime = seconds; },
    setVolume(volume, muted) { audio.volume = volume; audio.muted = muted; },
    stop() {
      cancelResume();
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    },
  };
}

/** Keeps the operating system's media controls (lock screen, media keys) in step. */
function useMediaSession() {
  const { track, meta } = useNowPlaying();
  const playing = useMusicStore(s => s.playing);

  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    const s = useMusicStore.getState;
    const handlers: [MediaSessionAction, MediaSessionActionHandler][] = [
      ["play", () => s().play()],
      ["pause", () => s().pause()],
      ["stop", () => s().pause()],
      ["previoustrack", () => s().previous()],
      ["nexttrack", () => s().next()],
      ["seekbackward", d => s().seek(s().position - (d.seekOffset ?? 10))],
      ["seekforward", d => s().seek(s().position + (d.seekOffset ?? 10))],
      ["seekto", d => { if (d.seekTime !== undefined) s().seek(d.seekTime); }],
    ];
    for (const [action, handler] of handlers) {
      try { navigator.mediaSession.setActionHandler(action, handler); } catch { /* unsupported action */ }
    }
    return () => {
      for (const [action] of handlers) {
        try { navigator.mediaSession.setActionHandler(action, null); } catch { /* unsupported action */ }
      }
      // Signed out: the lock screen must not keep showing what was playing.
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = "none";
    };
  }, []);

  useEffect(() => {
    if (!("mediaSession" in navigator) || typeof MediaMetadata === "undefined") return;
    if (!track) { navigator.mediaSession.metadata = null; return; }
    navigator.mediaSession.metadata = new MediaMetadata({
      title:  trackLabel(track, meta?.title),
      artist: meta?.artist ?? "",
      album:  meta?.album ?? "",
      artwork: meta?.hasArt ? [{ src: new URL(artUrl(track.path, useMusicStore.getState().artVersions[track.path]), location.origin).href }] : [],
    });
  }, [track, meta]);

  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    navigator.mediaSession.playbackState = track ? (playing ? "playing" : "paused") : "none";
  }, [track, playing]);
}

/** The folder of a path, for "Show in Files". */
function folderOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i <= 0 ? "/" : path.slice(0, i);
}

/**
 * The player bar at the foot of every page while anything is queued. It opens and closes the
 * expanded player (PlayerPanel) above it.
 */
function MiniPlayer() {
  const { track, meta } = useNowPlaying();
  const expanded = useMusicStore(s => s.panelOpen);
  const toggle = () => { const s = useMusicStore.getState(); if (s.panelOpen) s.closePanel(); else s.openPanel(); };
  const position = useMusicStore(s => s.position);
  const duration = useMusicStore(s => s.duration);
  if (!track) return null;
  const title = trackLabel(track, meta?.title);
  const subtitle = [meta?.artist, meta?.album].filter(Boolean).join(" · ");

  return (
    <section
      aria-label="Music player"
      style={{ height: BAR_HEIGHT }}
      className="fixed inset-x-0 bottom-0 z-30 bg-gray-900/95 backdrop-blur border-t border-gray-800 flex items-center gap-3 px-3 sm:px-4"
    >
      {/* Progress where the seek bar does not fit. */}
      <div className="sm:hidden absolute inset-x-0 top-0 h-0.5 bg-gray-800" aria-hidden="true">
        <div className="h-full bg-amber-500" style={{ width: `${duration > 0 ? (position / duration) * 100 : 0}%` }} />
      </div>
      <button type="button" onClick={toggle} title={expanded ? "Minimize the Music Player" : "Open the Music Player"}
        aria-expanded={expanded} aria-controls={PLAYER_PANEL_ID}
        className="flex items-center gap-3 min-w-0 flex-1 sm:flex-none sm:w-64 text-left rounded-lg focus-visible:outline-2 focus-visible:outline-amber-500">
        <CoverArt path={track.path} hasArt={meta?.hasArt ?? false} className="w-10 h-10 rounded-md shrink-0" />
        <span className="min-w-0">
          <span className={`block text-sm truncate ${track.unavailable ? "text-gray-500 line-through" : "text-gray-100"}`}>{title}</span>
          <span className="block text-xs text-gray-500 truncate">
            {subtitle || <span className="sm:hidden tabular-nums">{formatTime(position)} / {formatTime(duration)}</span>}
          </span>
        </span>
      </button>
      <TransportButtons />
      <div className="hidden sm:block flex-1 min-w-0"><SeekBar compact /></div>
      <div className="hidden lg:block"><VolumeControl /></div>
      <button type="button" onClick={toggle} aria-expanded={expanded} aria-controls={PLAYER_PANEL_ID}
        aria-label={expanded ? "Minimize the Music Player" : "Open the Music Player"} title={expanded ? "Minimize" : "Open the Music Player"}
        className="w-8 h-8 pointer-coarse:w-11 pointer-coarse:h-11 inline-flex items-center justify-center rounded-full text-gray-400 hover:text-white hover:bg-gray-800 focus-visible:outline-2 focus-visible:outline-amber-500">
        {expanded ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronUp size={16} aria-hidden="true" />}
      </button>
      {/* Stop and close: the queue goes, and the expanded player with it (the queue tab's own
          Clear keeps it open, where the playlists are still to hand). */}
      <button type="button" onClick={() => { const s = useMusicStore.getState(); s.clearQueue(); s.closePanel(); }}
        aria-label="Stop and close the player" title="Stop and close"
        className="w-8 h-8 pointer-coarse:w-11 pointer-coarse:h-11 inline-flex items-center justify-center rounded-full text-gray-500 hover:text-white hover:bg-gray-800 focus-visible:outline-2 focus-visible:outline-amber-500">
        <X size={15} aria-hidden="true" />
      </button>
    </section>
  );
}

/**
 * The Music Player's part of the app shell, mounted once beside the pages so it outlives
 * every navigation: the <audio> element, the player bar, the expanded player over the page
 * (PlayerPanel), the playlist dialogs, the OS media controls, and saving the player's state
 * for the next visit.
 *
 * Only while signed in: on sign-out the player stops and forgets its state (the state saved
 * for that user stays in localStorage and comes back when they sign in again).
 */
export function MusicShell() {
  const view = useAuthStore(s => s.view);
  const username = useAuthStore(s => s.username);
  const signedIn = view === "app" && username !== "";
  useEffect(() => {
    if (!signedIn) useMusicStore.getState().reset();
  }, [signedIn]);
  if (!signedIn) return null;
  return <SignedInPlayer username={username} />;
}

function SignedInPlayer({ username }: { username: string }) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const { path, navigate } = useRouter();
  // One player on screen at a time: the bar steps aside while the expanded player is up, and
  // the page gets its room back (the card floats over it, in the corner the bar used).
  const barShown = useMusicStore(s => s.queue.tracks.length > 0 && !s.panelOpen);

  /**
   * Files at the folder of `file`, in this tab. On a phone the sheet steps aside first (and
   * its history entry with it, before the address changes), so the folder is what shows;
   * beside a wide screen's card it stays open.
   */
  const showInFiles = async (file: string) => {
    const folder = folderOf(file);
    if (window.matchMedia("(max-width: 639.98px)").matches) {
      const gone = sheetClosed();
      useMusicStore.getState().closePanel();
      await gone;
    }
    if (path === "/files" || path.startsWith("/files/")) {
      void useFileStore.getState().navigateTo(folder);
    } else {
      useFileStore.getState().setPendingPath(folder);
      navigate("/files");
    }
  };

  // The engine first, so restoring can already load the track it resumes.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    attachAudioEngine(engineFor(audio));
    const s = useMusicStore.getState;
    const time = () => s().onTime(audio.currentTime, audio.duration);
    const on: [string, () => void][] = [
      ["playing", () => s().onPlaying(true)],
      ["pause", () => s().onPlaying(false)],
      ["timeupdate", time],
      ["durationchange", time],
      ["ended", () => s().onEnded()],
      // A failed load with no src is the unload in stop(), not a track that cannot play.
      ["error", () => { if (audio.getAttribute("src")) void s().onError(); }],
    ];
    for (const [name, fn] of on) audio.addEventListener(name, fn);
    // One player at a time: Files opens in its own tab, which has a player of its own, so
    // a tab that starts playing tells the others to pause rather than talk over them.
    const others = "BroadcastChannel" in window ? new BroadcastChannel("anpan-music") : null;
    const announce = () => others?.postMessage("playing");
    audio.addEventListener("play", announce);
    // Through the store, so a track still being checked after a failure does not start again.
    if (others) others.onmessage = () => useMusicStore.getState().pause();
    return () => {
      for (const [name, fn] of on) audio.removeEventListener(name, fn);
      audio.removeEventListener("play", announce);
      others?.close();
      audio.pause();
      attachAudioEngine(null);
    };
  }, []);

  useEffect(() => {
    useMusicStore.getState().restore(username);
    void useMusicStore.getState().loadPlaylists();
  }, [username]);

  // Save at most every couple of seconds while anything changes (the position does, while
  // playing), and once more as the page goes away.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = useMusicStore.subscribe(() => {
      timer ??= setTimeout(() => { timer = null; useMusicStore.getState().persist(); }, PERSIST_EVERY_MS);
    });
    const flush = () => useMusicStore.getState().persist();
    window.addEventListener("pagehide", flush);
    return () => {
      unsubscribe();
      window.removeEventListener("pagehide", flush);
      if (timer) clearTimeout(timer);
      flush();
    };
  }, []);

  // Pages leave room for the bar: see the h-app utility in global.css.
  useEffect(() => {
    document.documentElement.style.setProperty("--player-bar-h", barShown ? BAR_HEIGHT : "0px");
    return () => { document.documentElement.style.setProperty("--player-bar-h", "0px"); };
  }, [barShown]);

  useMediaSession();

  return (
    <>
      <audio ref={audioRef} preload="metadata" className="hidden" />
      {barShown && <MiniPlayer />}
      <PlayerPanel onShowInFiles={file => void showInFiles(file)} />
      <SaveQueueDialog />
      <AddToPlaylistDialog />
    </>
  );
}
