/**
 * The Music Player's queue, as plain data and pure functions, so its rules can be tested
 * without an audio element or a store.
 *
 * `tracks` is the list as shown, in the order the user arranged it. `order` is the order they
 * play in: the identity while shuffle is off, a permutation of track indexes while it is on.
 * `cursor` is the place in `order` of the current track, -1 with none. Every function returns
 * a new queue and leaves its input alone.
 */

/** One entry of the queue. */
export interface QueueTrack {
  /** Absolute path under the files root. */
  path:  string;
  /** A title known without reading the file (an .m3u's #EXTINF), else null. */
  title: string | null;
  /** Set once the file is known not to play: gone, outside the root, or undecodable. */
  unavailable?: boolean;
}

export type RepeatMode = "off" | "all" | "one";

export interface Queue {
  tracks:   QueueTrack[];
  order:    number[];
  cursor:   number;
  shuffled: boolean;
}

export const EMPTY_QUEUE: Queue = { tracks: [], order: [], cursor: -1, shuffled: false };

/** A source of numbers in [0, 1); Math.random in the app, a fixed sequence in tests. */
export type Random = () => number;

function identity(n: number): number[] {
  return Array.from({ length: n }, (_, i) => i);
}

/** Fisher–Yates over a copy. */
function shuffled<T>(items: readonly T[], random: Random): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** The index in `tracks` of the current track, or -1. */
export function currentIndex(q: Queue): number {
  return q.cursor >= 0 ? (q.order[q.cursor] ?? -1) : -1;
}

/** The current track, or null. */
export function currentTrack(q: Queue): QueueTrack | null {
  const i = currentIndex(q);
  return i >= 0 ? (q.tracks[i] ?? null) : null;
}

/**
 * A new queue of `tracks`, starting at `start`. Shuffled, the start track plays first and the
 * rest follow in a random order.
 */
export function queueOf(tracks: readonly QueueTrack[], start = 0, shuffle = false, random: Random = Math.random): Queue {
  if (tracks.length === 0) return { ...EMPTY_QUEUE, shuffled: shuffle };
  const first = Math.min(Math.max(0, start), tracks.length - 1);
  const order = shuffle
    ? [first, ...shuffled(identity(tracks.length).filter(i => i !== first), random)]
    : identity(tracks.length);
  return { tracks: [...tracks], order, cursor: shuffle ? 0 : first, shuffled: shuffle };
}

/** Turn shuffle on (the current track stays current, the rest are shuffled after it) or off. */
export function setShuffle(q: Queue, on: boolean, random: Random = Math.random): Queue {
  if (on === q.shuffled) return q;
  const cur = currentIndex(q);
  if (!on) return { ...q, order: identity(q.tracks.length), cursor: cur, shuffled: false };
  const rest = shuffled(identity(q.tracks.length).filter(i => i !== cur), random);
  return { ...q, order: cur >= 0 ? [cur, ...rest] : rest, cursor: cur >= 0 ? 0 : -1, shuffled: true };
}

/**
 * Insert `tracks` to play right after the current one ("Play Next"). They are listed after it
 * too. With nothing current they start the queue, the first of them current.
 */
export function insertNext(q: Queue, tracks: readonly QueueTrack[]): Queue {
  if (tracks.length === 0) return q;
  const cur = currentIndex(q);
  if (cur < 0) {
    const at = q.tracks.length;
    const appended = append(q, tracks);
    return { ...appended, cursor: appended.order.indexOf(at) };
  }
  const k = tracks.length;
  const at = cur + 1;
  const list = [...q.tracks.slice(0, at), ...tracks, ...q.tracks.slice(at)];
  const shifted = q.order.map(i => (i >= at ? i + k : i));
  const added = identity(k).map(j => at + j);
  const order = q.shuffled
    ? [...shifted.slice(0, q.cursor + 1), ...added, ...shifted.slice(q.cursor + 1)]
    : identity(list.length);
  return { ...q, tracks: list, order, cursor: q.shuffled ? q.cursor : cur };
}

/** Add `tracks` at the end of the queue ("Add to Queue"); they play last, shuffled or not. */
export function append(q: Queue, tracks: readonly QueueTrack[]): Queue {
  if (tracks.length === 0) return q;
  const from = q.tracks.length;
  return {
    ...q,
    tracks: [...q.tracks, ...tracks],
    order:  [...q.order, ...identity(tracks.length).map(j => from + j)],
  };
}

/**
 * Remove the track at `index` of the list. Removing the current one makes the track after it
 * current (or the one before, at the end); the caller decides whether to play it.
 */
export function removeAt(q: Queue, index: number): Queue {
  if (index < 0 || index >= q.tracks.length) return q;
  const pos = q.order.indexOf(index);
  const tracks = q.tracks.filter((_, i) => i !== index);
  const order = q.order.filter(i => i !== index).map(i => (i > index ? i - 1 : i));
  let cursor = q.cursor;
  if (tracks.length === 0) cursor = -1;
  else if (pos < q.cursor) cursor = q.cursor - 1;
  else if (pos === q.cursor) cursor = Math.min(q.cursor, order.length - 1);
  return { ...q, tracks, order, cursor };
}

/** Move the track at `from` in the list to `to`. The current track stays current. */
export function move(q: Queue, from: number, to: number): Queue {
  const n = q.tracks.length;
  if (from === to || from < 0 || to < 0 || from >= n || to >= n) return q;
  const cur = currentIndex(q);
  const indexes = identity(n);
  indexes.splice(to, 0, indexes.splice(from, 1)[0]!);
  // indexes[newPlace] = oldIndex; invert it to map old indexes to new places.
  const newPlace = new Array<number>(n);
  indexes.forEach((old, place) => { newPlace[old] = place; });
  const tracks = indexes.map(i => q.tracks[i]!);
  if (!q.shuffled) return { ...q, tracks, order: identity(n), cursor: cur >= 0 ? newPlace[cur]! : -1 };
  return { ...q, tracks, order: q.order.map(i => newPlace[i]!) };
}

/** Make the track at list `index` current. */
export function jumpTo(q: Queue, index: number): Queue {
  const pos = q.order.indexOf(index);
  return pos < 0 ? q : { ...q, cursor: pos };
}

/** Mark the track at list `index` as one that will not play. */
export function markUnavailable(q: Queue, index: number): Queue {
  const t = q.tracks[index];
  if (!t || t.unavailable) return q;
  const tracks = [...q.tracks];
  tracks[index] = { ...t, unavailable: true };
  return { ...q, tracks };
}

/**
 * The cursor of the next playable track going `dir` from the current one, or null when the
 * queue ends there. Unavailable tracks are passed over. Repeat "all" wraps around; "one" only
 * matters when a track ends by itself, which the caller handles, so a skip moves on as with
 * "off".
 */
export function stepCursor(q: Queue, dir: 1 | -1, repeat: RepeatMode): number | null {
  const n = q.order.length;
  if (n === 0) return null;
  let pos = q.cursor;
  for (let tries = 0; tries < n; tries++) {
    pos += dir;
    if (pos >= n || pos < 0) {
      if (repeat !== "all") return null;
      pos = dir === 1 ? 0 : n - 1;
    }
    const track = q.tracks[q.order[pos]!];
    if (track && !track.unavailable) return pos;
  }
  return null;
}

/** The next repeat mode in the button's cycle: off → all → one → off. */
export function nextRepeat(mode: RepeatMode): RepeatMode {
  return mode === "off" ? "all" : mode === "all" ? "one" : "off";
}
