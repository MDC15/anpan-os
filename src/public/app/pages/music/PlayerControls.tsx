import { useState } from "react";
import { Pause, Play, Repeat, Repeat1, Shuffle, SkipBack, SkipForward, Volume2, VolumeX, Disc3 } from "lucide-react";
import { useMusicStore, artUrl, fileName } from "../../stores/musicStore";
import { currentTrack } from "../../lib/music-queue";
import type { QueueTrack } from "../../lib/music-queue";

/** "3:07", or "1:02:03" past an hour. */
export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const s = Math.floor(seconds % 60);
  const m = Math.floor(seconds / 60) % 60;
  const h = Math.floor(seconds / 3600);
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** A track's name for display: its tag title, a playlist file's title, or the file name. */
export function trackLabel(track: QueueTrack, tagTitle?: string | null): string {
  return tagTitle || track.title || fileName(track.path).replace(/\.[^.]+$/, "");
}

/** The current track with its tags, if read. */
export function useNowPlaying() {
  const track = useMusicStore(s => currentTrack(s.queue));
  const meta = useMusicStore(s => (track ? s.meta[track.path] ?? null : null));
  return { track, meta };
}

const ICON_BTN = "inline-flex items-center justify-center rounded-full text-gray-300 hover:text-white hover:bg-gray-800 transition-colors disabled:opacity-40 disabled:hover:bg-transparent focus-visible:outline-2 focus-visible:outline-amber-500";

/**
 * Shuffle, previous, play/pause, next, repeat: larger in the expanded player, and in the
 * mini-player on a phone only previous, play/pause and next, for room.
 */
export function TransportButtons({ large = false }: { large?: boolean }) {
  const playing  = useMusicStore(s => s.playing);
  const shuffled = useMusicStore(s => s.queue.shuffled);
  const repeat   = useMusicStore(s => s.repeat);
  const hasTrack = useMusicStore(s => s.queue.tracks.length > 0);
  const { toggle, next, previous, toggleShuffle, cycleRepeat } = useMusicStore.getState();
  const icon = large ? 20 : 16;
  const small = large ? "w-10 h-10" : "w-8 h-8 pointer-coarse:w-11 pointer-coarse:h-11";
  const optional = large ? "" : "max-sm:hidden";

  const repeatLabel = repeat === "off" ? "Repeat: off" : repeat === "all" ? "Repeat: all" : "Repeat: one track";
  return (
    <div className="flex items-center gap-1">
      <button type="button" onClick={toggleShuffle} aria-pressed={shuffled} aria-label="Shuffle" title="Shuffle"
        className={`${ICON_BTN} ${small} ${optional} ${shuffled ? "text-amber-400" : ""}`}>
        <Shuffle size={icon - 2} aria-hidden="true" />
      </button>
      <button type="button" onClick={previous} disabled={!hasTrack} aria-label="Previous track" title="Previous"
        className={`${ICON_BTN} ${small}`}>
        <SkipBack size={icon} aria-hidden="true" />
      </button>
      <button type="button" onClick={toggle} disabled={!hasTrack} aria-label={playing ? "Pause" : "Play"} title={playing ? "Pause" : "Play"}
        className={`inline-flex items-center justify-center rounded-full bg-amber-500 text-black hover:bg-amber-400 disabled:opacity-40 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-500 ${large ? "w-14 h-14" : "w-9 h-9 pointer-coarse:w-11 pointer-coarse:h-11"}`}>
        {playing ? <Pause size={icon + 2} aria-hidden="true" /> : <Play size={icon + 2} className="translate-x-px" aria-hidden="true" />}
      </button>
      <button type="button" onClick={next} disabled={!hasTrack} aria-label="Next track" title="Next"
        className={`${ICON_BTN} ${small}`}>
        <SkipForward size={icon} aria-hidden="true" />
      </button>
      <button type="button" onClick={cycleRepeat} aria-label={repeatLabel} title={repeatLabel}
        className={`${ICON_BTN} ${small} ${optional} ${repeat !== "off" ? "text-amber-400" : ""}`}>
        {repeat === "one" ? <Repeat1 size={icon - 2} aria-hidden="true" /> : <Repeat size={icon - 2} aria-hidden="true" />}
      </button>
    </div>
  );
}

/**
 * The seek slider with elapsed and total time. Dragging with a pointer seeks once, on
 * release; the arrow keys seek at each step.
 */
export function SeekBar({ compact = false }: { compact?: boolean }) {
  const position = useMusicStore(s => s.position);
  const duration = useMusicStore(s => s.duration);
  const [scrub, setScrub] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const shown = scrub ?? position;
  const max = duration > 0 ? duration : 0;

  const commit = (value: number) => {
    useMusicStore.getState().seek(value);
    setScrub(null);
  };

  return (
    <div className={`flex items-center gap-2 min-w-0 ${compact ? "text-[10px]" : "text-xs"} text-gray-400 tabular-nums`}>
      <span className="w-10 text-right shrink-0">{formatTime(shown)}</span>
      <input
        type="range"
        min={0}
        max={max}
        step={0.5}
        value={Math.min(shown, max)}
        disabled={max === 0}
        aria-label="Seek"
        aria-valuetext={`${formatTime(shown)} of ${formatTime(max)}`}
        onPointerDown={() => setDragging(true)}
        onPointerUp={e => { setDragging(false); commit(Number((e.target as HTMLInputElement).value)); }}
        // A cancelled drag (a touch taken over by a scroll, say) seeks nowhere and lets go.
        onPointerCancel={() => { setDragging(false); setScrub(null); }}
        onChange={e => {
          const v = Number(e.target.value);
          if (dragging) setScrub(v);
          else commit(v);
        }}
        className="flex-1 min-w-0 accent-amber-500 h-1 cursor-pointer disabled:cursor-default"
      />
      <span className="w-10 shrink-0">{formatTime(max)}</span>
    </div>
  );
}

/**
 * Mute button and volume slider. `wide` (the expanded player) stretches the slider across its
 * container and shows the level at its end, laid out like the seek bar above it (a 2.5rem slot
 * each side) so the two tracks line up.
 */
export function VolumeControl({ wide = false }: { wide?: boolean }) {
  const volume = useMusicStore(s => s.volume);
  const muted  = useMusicStore(s => s.muted);
  const { setVolume, toggleMute } = useMusicStore.getState();
  const silent = muted || volume === 0;
  const level = Math.round((muted ? 0 : volume) * 100);
  const mute = (
    <button type="button" onClick={toggleMute} aria-pressed={muted} aria-label={muted ? "Unmute" : "Mute"} title={muted ? "Unmute" : "Mute"}
      className={`${ICON_BTN} w-8 h-8`}>
      {silent ? <VolumeX size={16} aria-hidden="true" /> : <Volume2 size={16} aria-hidden="true" />}
    </button>
  );
  return (
    <div className={`flex items-center ${wide ? "gap-2 w-full" : "gap-1.5"}`}>
      {wide ? <span className="w-10 shrink-0 flex justify-end">{mute}</span> : mute}
      <input
        type="range" min={0} max={1} step={0.05}
        value={muted ? 0 : volume}
        onChange={e => setVolume(Number(e.target.value))}
        aria-label="Volume"
        aria-valuetext={`${level}%`}
        className={`${wide ? "flex-1 min-w-0" : "w-20"} accent-amber-500 h-1 cursor-pointer`}
      />
      {/* The slider already says its level to a screen reader (aria-valuetext). */}
      {wide && <span className="w-10 shrink-0 text-xs text-gray-400 tabular-nums" aria-hidden="true">{level}%</span>}
    </div>
  );
}

/**
 * The current track's cover, or a disc where it has none. A fresh <img> per track, so a
 * failed load of one cover does not hide the next.
 */
export function CoverArt({ path, hasArt, className }: { path: string | null; hasArt: boolean; className: string }) {
  const version = useMusicStore(s => (path ? s.artVersions[path] ?? 0 : 0));
  const src = path ? artUrl(path, version) : null;
  const [failed, setFailed] = useState<string | null>(null);
  if (src && hasArt && failed !== src) {
    return <img key={src} src={src} alt="" onError={() => setFailed(src)} className={`${className} object-cover`} />;
  }
  return (
    <div className={`${className} flex items-center justify-center bg-gray-800 text-gray-600`} aria-hidden="true">
      <Disc3 className="w-1/2 h-1/2" />
    </div>
  );
}
