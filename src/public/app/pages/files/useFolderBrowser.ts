import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/api";
import { normalizePath, parentPath } from "./helpers";
import { listingCache, nextReadMark, sortEntries } from "./listing-cache";
import type { FileEntry } from "./types";

/** A listing as the server answered it: the entries, or why the folder could not be read. */
export type ListingAnswer = { entries: FileEntry[] } | { error: string };

/**
 * List `path` from the server, sorted, and keep it in the listing cache the Files page shares.
 * A folder that cannot be read is dropped from the cache.
 */
export async function fetchListing(path: string): Promise<ListingAnswer> {
  const readAt = nextReadMark();
  try {
    const { data, error } = await api.api.files.list.get({ query: { path } });
    if (error) {
      listingCache.failed(path, readAt);
      return { error: (error.value as { error?: string } | null)?.error ?? `Cannot open "${path}"` };
    }
    const entries = sortEntries(data as unknown as FileEntry[]);
    if (listingCache.set(path, entries, readAt)) return { entries };
    // Refused by the cache: a newer listing is held (shown instead), or the folder was
    // forgotten after this read set off (a job wrote into it, say), so the folder as read may
    // be out of date. It is read once more rather than shown as it was.
    const newer = listingCache.get(path);
    if (newer && newer.readAt > readAt) return { entries: newer.entries };
    return await readAgain(path);
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

/** A second read, after the first came back out of date; its answer is shown whatever the cache does. */
async function readAgain(path: string): Promise<ListingAnswer> {
  const readAt = nextReadMark();
  const { data, error } = await api.api.files.list.get({ query: { path } });
  if (error) {
    listingCache.failed(path, readAt);
    return { error: (error.value as { error?: string } | null)?.error ?? `Cannot open "${path}"` };
  }
  const entries = sortEntries(data as unknown as FileEntry[]);
  if (listingCache.set(path, entries, readAt)) return { entries };
  // Refused again: a newer listing is held (shown instead), or the folder changed during this
  // read too. Not shown as current: it says so. "Open it again", not "Refresh": when it was a
  // move to this folder that failed, the folder on screen is still the one before it, and
  // Refresh would read that one.
  const newer = listingCache.get(path);
  if (newer && newer.readAt > readAt) return { entries: newer.entries };
  return { error: `"${path}" changed while it was being read. Open it again to see it as it is now.` };
}

/** The state of one folder browser, and what it can do. */
export interface FolderBrowser {
  /** The folder shown; before the first one has opened, the folder it started from. */
  path:    string;
  entries: FileEntry[];
  /** Whether `path` has been listed since the browser opened (false while the first one loads, or after it failed). */
  listed:  boolean;
  /** A listing is on its way with nothing of that folder to show yet. */
  loading: boolean;
  /** Why the last folder asked for could not be opened; "" when it could. */
  error:   string;
  /** The folder that last failed to open, for "use this path anyway". */
  failedPath: string | null;
  /** `error` as it is right now, before the next render (for the address bar, after it opened a path). */
  readError:  () => string;
  canBack:    boolean;
  canForward: boolean;
  /** Open `path`; resolves to whether it opened. A failure leaves the folder shown as it was. */
  navigate:   (path: string) => Promise<boolean>;
  back:       () => void;
  forward:    () => void;
  up:         () => void;
  /** Read the folder shown again. */
  refresh:    () => Promise<boolean>;
  dismissError: () => void;
}

/**
 * One folder browser's own navigation: the folder shown, its history and its errors, apart
 * from the Files page's (a dialog browsing for a destination must not move the page). It
 * shares the page's listing cache, so a folder seen in either opens at once in both, and is
 * read again in the background.
 *
 * @param initialPath - The folder to start in. If it cannot be opened, it stays the browser's
 *   `path` (with `listed` false), so a picker can still hand back a path that does not exist yet.
 */
export function useFolderBrowser(initialPath: string): FolderBrowser {
  const given = initialPath.trim() === "" ? "/" : initialPath;
  const start = normalizePath(given);
  // Held as given until a folder opens: a picker hands back exactly the path it was given
  // ("${DATA}/app", "/srv/new/") when that path cannot be listed.
  const [path, setPath] = useState(given);
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [listed, setListed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [failedPath, setFailedPath] = useState<string | null>(null);
  const [history, setHistory] = useState<BrowseHistory>({ stack: [], idx: -1 });

  /** Counts requests: only the newest may change what is shown. */
  const requestRef = useRef(0);
  const pathRef = useRef(path);
  pathRef.current = path;
  const errorRef = useRef("");

  /**
   * Show `target`: from the cache at once when it is there, then as the server answers.
   * `record` says what happens to the history once it is shown (see nextHistory); nothing
   * happens to it when it is not, so a Back to a folder that fails leaves the history as it was.
   */
  const open = useCallback(async (target: string, record: HistoryRecord): Promise<boolean> => {
    const key = normalizePath(target);
    const id = ++requestRef.current;
    const cached = listingCache.get(key);
    const show = (list: FileEntry[]) => {
      setEntries(list);
      setPath(key);
      setListed(true);
      setError("");
      setFailedPath(null);
      errorRef.current = "";
    };
    // A listing to show means nothing is loading, whatever an earlier request left behind.
    setLoading(!cached);
    if (cached) {
      show(cached.entries);
      setHistory(h => nextHistory(h, record, key));
    }

    const answer = await fetchListing(key);
    if (id !== requestRef.current) return "entries" in answer;
    setLoading(false);
    if ("entries" in answer) {
      show(answer.entries);
      if (!cached) setHistory(h => nextHistory(h, record, key));
      return true;
    }
    setError(answer.error);
    setFailedPath(key);
    errorRef.current = answer.error;
    // The folder on screen (shown from the cache, or a refresh of it) can no longer be read:
    // what it showed is of a folder no longer there. A failed move elsewhere keeps the old one.
    if (cached || key === normalizePath(pathRef.current)) { setEntries([]); setListed(false); }
    return false;
  }, []);

  // The first folder, once.
  useEffect(() => { void open(start, "push"); }, [open, start]);

  const back = () => {
    if (history.idx <= 0) return;
    const idx = history.idx - 1;
    void open(history.stack[idx]!, { idx });
  };
  const forward = () => {
    if (history.idx >= history.stack.length - 1) return;
    const idx = history.idx + 1;
    void open(history.stack[idx]!, { idx });
  };

  return {
    path, entries, listed, loading, error, failedPath,
    readError:  () => errorRef.current,
    canBack:    history.idx > 0,
    canForward: history.idx < history.stack.length - 1,
    navigate:   (p) => open(p, "push"),
    back, forward,
    up:         () => { void open(parentPath(pathRef.current), "push"); },
    refresh:    () => open(pathRef.current, "keep"),
    dismissError: () => { setError(""); setFailedPath(null); errorRef.current = ""; },
  };
}

/** A browser's history: the folders visited, and where in them it is. */
export interface BrowseHistory { stack: string[]; idx: number }

/**
 * What a shown folder does to the history: "push" adds it after the current place, dropping
 * what was ahead (not twice in a row); `{ idx }` moves to that place (Back, Forward); "keep"
 * leaves it (a refresh).
 */
export type HistoryRecord = "push" | "keep" | { idx: number };

/** The history once `path` has been shown with `record`. */
export function nextHistory(history: BrowseHistory, record: HistoryRecord, path: string): BrowseHistory {
  if (record === "keep") return history;
  if (record !== "push") return record.idx === history.idx ? history : { ...history, idx: record.idx };
  const { stack, idx } = history;
  if (stack[idx] === path) return history;
  const next = [...stack.slice(0, idx + 1), path];
  return { stack: next, idx: next.length - 1 };
}
