import { test, expect, describe } from "bun:test";
import {
  EMPTY_QUEUE, append, currentIndex, insertNext, jumpTo, markUnavailable, move, nextRepeat,
  queueOf, removeAt, setShuffle, stepCursor,
} from "../src/public/app/lib/music-queue";
import type { Queue, QueueTrack } from "../src/public/app/lib/music-queue";

const t = (...names: string[]): QueueTrack[] => names.map(n => ({ path: `/m/${n}`, title: null }));
const names = (q: Queue) => q.tracks.map(x => x.path.slice(3));
/** The names in play order. */
const played = (q: Queue) => q.order.map(i => q.tracks[i]!.path.slice(3));
const current = (q: Queue) => q.tracks[currentIndex(q)]?.path.slice(3) ?? null;
/** A fixed "random" sequence, so shuffles are repeatable. */
const seq = (...xs: number[]) => { let i = 0; return () => xs[i++ % xs.length]!; };

describe("queueOf", () => {
  test("in order from the start track", () => {
    const q = queueOf(t("a", "b", "c"), 1);
    expect(played(q)).toEqual(["a", "b", "c"]);
    expect(current(q)).toBe("b");
  });

  test("shuffled, the start track plays first and every track once", () => {
    const q = queueOf(t("a", "b", "c", "d"), 2, true, seq(0.1, 0.9, 0.5));
    expect(played(q)[0]).toBe("c");
    expect([...played(q)].sort()).toEqual(["a", "b", "c", "d"]);
    expect(current(q)).toBe("c");
    // The list as shown keeps its order.
    expect(names(q)).toEqual(["a", "b", "c", "d"]);
  });

  test("empty", () => {
    expect(queueOf([])).toEqual(EMPTY_QUEUE);
  });
});

describe("insertNext (Play Next)", () => {
  test("goes right after the current track, in the list and in play order", () => {
    const q = insertNext(queueOf(t("a", "b", "c"), 1), t("x", "y"));
    expect(names(q)).toEqual(["a", "b", "x", "y", "c"]);
    expect(played(q)).toEqual(["a", "b", "x", "y", "c"]);
    expect(current(q)).toBe("b");
  });

  test("shuffled, they play next all the same", () => {
    const base = queueOf(t("a", "b", "c", "d"), 0, true, seq(0.99, 0.0, 0.5));
    const q = insertNext(base, t("x"));
    expect(current(q)).toBe("a");
    expect(played(q)[q.cursor + 1]).toBe("x");
    expect([...played(q)].sort()).toEqual(["a", "b", "c", "d", "x"]);
  });

  test("on an empty queue they start it", () => {
    const q = insertNext(EMPTY_QUEUE, t("x", "y"));
    expect(names(q)).toEqual(["x", "y"]);
    expect(current(q)).toBe("x");
  });
});

describe("append (Add to Queue)", () => {
  test("plays last, shuffled or not", () => {
    expect(played(append(queueOf(t("a", "b")), t("z")))).toEqual(["a", "b", "z"]);
    const s = append(queueOf(t("a", "b", "c"), 0, true, seq(0.3)), t("z"));
    expect(played(s).at(-1)).toBe("z");
  });
});

describe("removeAt", () => {
  test("before the current track keeps it current", () => {
    const q = removeAt(queueOf(t("a", "b", "c"), 2), 0);
    expect(names(q)).toEqual(["b", "c"]);
    expect(current(q)).toBe("c");
  });

  test("the current track hands over to the next, or the previous at the end", () => {
    expect(current(removeAt(queueOf(t("a", "b", "c"), 1), 1))).toBe("c");
    expect(current(removeAt(queueOf(t("a", "b", "c"), 2), 2))).toBe("b");
  });

  test("the last track leaves an empty queue", () => {
    const q = removeAt(queueOf(t("a")), 0);
    expect(q.tracks).toEqual([]);
    expect(q.cursor).toBe(-1);
  });

  test("shuffled, play order stays a permutation of what is left", () => {
    const q = removeAt(queueOf(t("a", "b", "c", "d"), 0, true, seq(0.5, 0.2)), 2);
    expect([...q.order].sort()).toEqual([0, 1, 2]);
    expect(current(q)).toBe("a");
  });
});

describe("move", () => {
  test("in order, play order follows the list and the current track stays current", () => {
    const q = move(queueOf(t("a", "b", "c", "d"), 1), 3, 0);
    expect(names(q)).toEqual(["d", "a", "b", "c"]);
    expect(played(q)).toEqual(["d", "a", "b", "c"]);
    expect(current(q)).toBe("b");
  });

  test("shuffled, play order is unchanged", () => {
    const base = queueOf(t("a", "b", "c", "d"), 0, true, seq(0.7, 0.1));
    const q = move(base, 0, 3);
    expect(played(q)).toEqual(played(base));
    expect(current(q)).toBe("a");
  });
});

describe("shuffle on and off", () => {
  test("on keeps the current track first; off returns to list order at the same track", () => {
    const on = setShuffle(queueOf(t("a", "b", "c", "d"), 2), true, seq(0.4, 0.8));
    expect(current(on)).toBe("c");
    expect(on.cursor).toBe(0);
    const off = setShuffle(on, false);
    expect(played(off)).toEqual(["a", "b", "c", "d"]);
    expect(current(off)).toBe("c");
  });
});

describe("stepCursor", () => {
  test("off stops at either end; all wraps", () => {
    const end = queueOf(t("a", "b"), 1);
    expect(stepCursor(end, 1, "off")).toBeNull();
    expect(stepCursor(end, 1, "all")).toBe(0);
    const start = queueOf(t("a", "b"), 0);
    expect(stepCursor(start, -1, "off")).toBeNull();
    expect(stepCursor(start, -1, "all")).toBe(1);
  });

  test("passes over unavailable tracks, and gives up when none can play", () => {
    let q = markUnavailable(queueOf(t("a", "b", "c"), 0), 1);
    expect(stepCursor(q, 1, "off")).toBe(2);
    q = markUnavailable(markUnavailable(q, 2), 0);
    expect(stepCursor(q, 1, "all")).toBeNull();
  });
});

test("jumpTo and the repeat cycle", () => {
  const q = jumpTo(queueOf(t("a", "b", "c"), 0, true, seq(0.5)), 1);
  expect(current(q)).toBe("b");
  expect([nextRepeat("off"), nextRepeat("all"), nextRepeat("one")]).toEqual(["all", "one", "off"]);
});
