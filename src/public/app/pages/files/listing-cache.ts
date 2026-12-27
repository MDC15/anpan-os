/**
 * Folder listings kept on the client, so going back to a folder shows it at once while it is
 * read again in the background. Shared by the Files page and its folder browser dialog.
 *
 * Bounded, least recently used first out: the last {@link LISTING_CACHE_SIZE} folders opened.
 * A listing is only ever replaced by one read later (see `readAt`), so an old answer arriving
 * late cannot undo a newer one. Pure apart from the shared instance at the end; tested in
 * tests/listing-cache.test.ts.
 */
import { normalizePath } from "./helpers";
import type { FileEntry } from "./types";

/** How many folders are kept. */
export const LISTING_CACHE_SIZE = 30;

/**
 * One collator for every sort: building one per comparison, as `localeCompare` does, costs
 * more than the comparison itself in a folder of thousands. Default options, so the order is
 * the one `localeCompare` gave.
 */
const collator = new Intl.Collator();

/** The listing order: folders first, then by name in the user's language. */
export function compareEntries(a: FileEntry, b: FileEntry): number {
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
  return collator.compare(a.name, b.name);
}

/** `entries` sorted in place in the listing order, and returned. */
export function sortEntries<T extends FileEntry>(entries: T[]): T[] {
  return entries.sort(compareEntries);
}

let clock = 0;
/**
 * A new mark on one clock shared by everything that reads folders or changes them: what a
 * listing records as when it set off, and what a job records as when it ended, so either can
 * tell which came first.
 */
export function nextReadMark(): number {
  return ++clock;
}

/** A folder's listing, and when the read that produced it set off (see {@link nextReadMark}). */
export interface CachedListing {
  entries: FileEntry[];
  readAt:  number;
}

/** How many forgotten folders are remembered as such; see {@link ListingCache.forgotten}. */
const MAX_BOUNDARIES = 200;

/** A least-recently-used store of folder listings, keyed by normalised path. */
export class ListingCache {
  private readonly listings = new Map<string, CachedListing>();
  /**
   * When each folder alone ("=" before its path), or each folder and everything inside it
   * ("*" before its path), was last forgotten, on the read clock. Kept apart, so forgetting a
   * folder alone never shortens what forgetting its tree covers. A read that set off before
   * then may have seen the folder as it was before the change, and is not kept. Oldest first,
   * at most MAX_BOUNDARIES.
   */
  private readonly forgotten = new Map<string, number>();
  /** When everything was last forgotten. */
  private clearedAt = 0;

  /**
   * @param max - How many folders are kept.
   * @param now - The read clock: a mark later than any read set off so far.
   */
  constructor(private readonly max = LISTING_CACHE_SIZE, private readonly now: () => number = nextReadMark) {}

  /** Remember that `key` (with `tree`, and all inside it) was forgotten at `at` (now, by default). */
  private forget(key: string, tree: boolean, at = this.now()): void {
    const slot = `${tree ? "*" : "="}${key}`;
    const before = this.forgotten.get(slot) ?? 0;
    this.forgotten.delete(slot);
    this.forgotten.set(slot, Math.max(before, at));
    while (this.forgotten.size > MAX_BOUNDARIES) {
      const oldest = this.forgotten.keys().next().value;
      if (oldest === undefined) break;
      this.forgotten.delete(oldest);
      // A boundary dropped for room is kept as a forget-everything, which only ever refuses more.
      this.clearedAt = Math.max(this.clearedAt, this.now());
    }
  }

  /** Whether a read of `key` that set off at `readAt` began before the folder was last forgotten. */
  private stale(key: string, readAt: number): boolean {
    if (readAt <= this.clearedAt) return true;
    for (const [slot, at] of this.forgotten) {
      if (readAt > at) continue;
      const tree = slot[0] === "*";
      const path = slot.slice(1);
      if (path === key || (tree && (path === "/" || key.startsWith(`${path}/`)))) return true;
    }
    return false;
  }

  /** The listing of `path`, which becomes the most recently used; undefined when not held. */
  get(path: string): CachedListing | undefined {
    const key = normalizePath(path);
    const found = this.listings.get(key);
    if (found) {
      // A Map keeps insertion order: re-inserting moves it to the end, the most recent.
      this.listings.delete(key);
      this.listings.set(key, found);
    }
    return found;
  }

  /**
   * Hold `entries` as the listing of `path`, read at `readAt`, unless a listing read later is
   * already held, or the folder was forgotten after the read set off (it may be from before
   * the change that made it be forgotten). The least recently used folder goes when there
   * are too many.
   *
   * @returns Whether it was stored.
   */
  set(path: string, entries: FileEntry[], readAt: number): boolean {
    const key = normalizePath(path);
    const held = this.listings.get(key);
    if (held && held.readAt > readAt) return false;
    if (this.stale(key, readAt)) return false;
    this.listings.delete(key);
    this.listings.set(key, { entries, readAt });
    while (this.listings.size > this.max) {
      const oldest = this.listings.keys().next().value;
      if (oldest === undefined) break;
      this.listings.delete(oldest);
    }
    return true;
  }

  /** Forget the listing of `path` alone: its entries changed. */
  invalidate(path: string): void {
    const key = normalizePath(path);
    this.listings.delete(key);
    this.forget(key, false);
  }

  /**
   * A read of `path` that set off at `readAt` could not list it. What is held is forgotten
   * unless it was read later (a newer read succeeded: the failure is older news), and so are
   * reads that set off before the failed one.
   */
  failed(path: string, readAt: number): void {
    const key = normalizePath(path);
    const held = this.listings.get(key);
    if (held && held.readAt > readAt) return;
    this.listings.delete(key);
    this.forget(key, false, readAt);
  }

  /** Forget `path` and every folder inside it: it was moved, renamed or deleted. */
  invalidateTree(path: string): void {
    const root = normalizePath(path);
    const prefix = root === "/" ? "/" : `${root}/`;
    for (const key of [...this.listings.keys()]) {
      if (key === root || key.startsWith(prefix)) this.listings.delete(key);
    }
    this.forget(root, true);
  }

  /** Forget everything. */
  clear(): void {
    this.listings.clear();
    this.forgotten.clear();
    this.clearedAt = this.now();
  }

  /** The folders held, least recently used first. */
  paths(): string[] {
    return [...this.listings.keys()];
  }
}

/** The listings of the Files page and its dialogs. */
export const listingCache = new ListingCache();
