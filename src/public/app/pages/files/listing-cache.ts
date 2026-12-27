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

/** A least-recently-used store of folder listings, keyed by normalised path. */
export class ListingCache {
  private readonly listings = new Map<string, CachedListing>();

  constructor(private readonly max = LISTING_CACHE_SIZE) {}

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
   * already held. The least recently used folder goes when there are too many.
   *
   * @returns Whether it was stored.
   */
  set(path: string, entries: FileEntry[], readAt: number): boolean {
    const key = normalizePath(path);
    const held = this.listings.get(key);
    if (held && held.readAt > readAt) return false;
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
    this.listings.delete(normalizePath(path));
  }

  /** Forget `path` and every folder inside it: it was moved, renamed or deleted. */
  invalidateTree(path: string): void {
    const root = normalizePath(path);
    const prefix = root === "/" ? "/" : `${root}/`;
    for (const key of [...this.listings.keys()]) {
      if (key === root || key.startsWith(prefix)) this.listings.delete(key);
    }
  }

  /** Forget everything. */
  clear(): void {
    this.listings.clear();
  }

  /** The folders held, least recently used first. */
  paths(): string[] {
    return [...this.listings.keys()];
  }
}

/** The listings of the Files page and its dialogs. */
export const listingCache = new ListingCache();
