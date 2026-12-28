import { create } from "zustand";
import { api } from "../lib/api";
import type { FileEntry, ViewMode, UploadItem, CtxMenu, SambaShare, ShareBackend, FileBrowserConfig } from "../pages/files/types";
import { ListingGate, normalizePath, parentPath, rangeSelection, type ListingToken } from "../pages/files/helpers";
import { joinName } from "../pages/files/batch-rename";
import type { BatchItemResult } from "../../../lib/rename-batch";
import { listingCache, nextReadMark, sortEntries } from "../pages/files/listing-cache";
import { useToastStore } from "./toastStore";
import { UploadControl, newUploadId, uploadInChunks } from "../lib/chunked-upload";
import { readStartAnswer, useJobsStore } from "./jobsStore";

function debounce<T extends unknown[]>(fn: (...args: T) => void, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (...args: T) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

/**
 * Where Home goes in Files: the configured start path when one is set, else the user's
 * home folder. The start path is where Files opens, so Home returning there keeps the two
 * the same place.
 */
export function homeFolder(startPath: string, homePath: string): string {
  return startPath.trim() || homePath;
}

type Bookmark = FileBrowserConfig["bookmarks"][number];
type ConfigAnswer = Promise<{ data: unknown; error: { value: unknown } | null }>;

/** The Files settings routes, as far as they are used here. */
function configApi() {
  return (api.api.files as unknown as { config: {
    get:   () => ConfigAnswer;
    patch: (body: Partial<FileBrowserConfig>) => ConfigAnswer;
    bookmarks: {
      post:   (body: Bookmark) => ConfigAnswer;
      patch:  (body: Bookmark) => ConfigAnswer;
      delete: (body: undefined, options: { query: { path: string } }) => ConfigAnswer;
    };
  } }).config;
}

/** A change to the Files settings. */
export interface ConfigChange {
  /** What it does to the settings, for showing it before the server has answered. */
  apply: (config: FileBrowserConfig) => FileBrowserConfig;
  send:  () => ConfigAnswer;
}

/** `config` with each of `changes` applied in turn. */
function withChanges(config: FileBrowserConfig, changes: readonly ConfigChange[]): FileBrowserConfig {
  return changes.reduce((result, change) => change.apply(result), config);
}

/** What a share request answers with, through Eden Treaty. */
interface ShareAnswer { data: unknown; error: { value: unknown } | null }

/**
 * Run a change to the shares, leaving the reason in `sambaError` when the server refuses
 * it or cannot be reached.
 *
 * Treaty does not throw for a refusal: it comes back as `error`, and one with no message
 * of ours (a validation failure, a proxy's page) must not pass for success.
 *
 * @returns Whether the server took the change.
 */
async function sambaChange(
  set: (state: { sambaError: string }) => void,
  request: () => Promise<ShareAnswer>,
  fallback: string,
): Promise<boolean> {
  set({ sambaError: "" });
  let reason: string | null;
  try {
    const { data, error } = await request();
    const told = (value: unknown) => (value as { error?: string } | null | undefined)?.error;
    reason = error ? told(error.value) ?? fallback : told(data) ?? null;
  } catch (e) {
    reason = e instanceof Error ? e.message : fallback;
  }
  if (reason === null) return true;
  set({ sambaError: reason });
  return false;
}

/** A bookmark's default name: the folder's own name, or the path itself for "/". */
export function bookmarkLabel(path: string): string {
  const segments = path.split("/").filter(Boolean);
  return segments[segments.length - 1] ?? path;
}

const SHOW_HIDDEN_KEY = "anpan.files.showHidden";

/**
 * The first load of Files while it runs (see `initialize`), with the folder last asked
 * for that it has yet to show. Held here, not in the store: nothing renders from it.
 */
let firstLoad: { requested?: string } | null = null;

/**
 * The folder the user last went to whose listing has yet to answer, or null when none is
 * on its way. Only a navigation sets it: a refresh after an upload, a rename and the like
 * re-reads the folder it began in, and must never take over from a folder opened since.
 * A listing is shown only when it is for this folder, or, with none on its way, for the
 * folder already shown; any other answer is stale and dropped.
 */
let wantedPath: string | null = null;

/** The read of the Files settings on its way, if any (see `loadFileBrowserConfig`). */
let configRequest: Promise<boolean> | null = null;

/**
 * Settings saves and reads take turns, one at a time: a read cannot then answer with less
 * than a save already made, and replace it. `confirmedConfig` is what the server last had and
 * `pendingChanges` the saves not yet answered, oldest first; the settings on screen are
 * the one with the others applied. A refused save just drops out, and undoing it cannot
 * undo anything else. Bookmarks are saved one at a time, never as a whole list, and each
 * answer brings the stored list, changes made in other tabs included.
 */
let confirmedConfig: FileBrowserConfig;
const pendingChanges: ConfigChange[] = [];
let configQueue: Promise<unknown> = Promise.resolve();

/** Run `job`, which must not reject, after the settings reads and saves ahead of it. */
function inTurn<T>(job: () => Promise<T>): Promise<T> {
  const result = configQueue.then(job);
  configQueue = result;
  return result;
}

/** The read of the home folder on its way, if any (see `loadHomePath`). */
let homeRequest: Promise<void> | null = null;

/**
 * Listings still running, counted by folder. `loadingDir` stays on while the wanted (or
 * shown) folder is still being listed, so a stale answer landing first cannot clear it,
 * and the last answer always does, so it can never stay on.
 */
const dirRequestsInFlight = new Map<string, number>();

/** Persisted dotfile preference. Defaults to hiding them, as every file manager does. */
function readShowHidden(): boolean {
  try {
    return localStorage.getItem(SHOW_HIDDEN_KEY) === "1";
  } catch {
    return false;   // private mode / storage disabled
  }
}

/**
 * The entries a user can currently see.
 *
 * Everything acting on "all files" — select-all above all — has to go through this, or it
 * would reach dotfiles that are not on screen and cannot be deselected.
 */
export function visibleEntries(
  entries: FileEntry[],
  showHidden: boolean,
  filterQuery = "",
): FileEntry[] {
  const q = filterQuery.trim().toLocaleLowerCase();
  return entries.filter(e =>
    (showHidden || !e.name.startsWith(".")) &&
    // Matching is on the current directory's own entries only -- the listing is already
    // in hand, so filtering costs nothing and stays instant as the user types. It is
    // deliberately not recursive: a search that descends would need the server and would
    // turn a filter into a crawl of an unknown number of directories.
    (q === "" || e.name.toLocaleLowerCase().includes(q)));
}

interface NavHistory {
  stack: string[];
  idx:   number;
}

export interface NewShare {
  name:     string;
  path:     string;
  comment:  string;
  readOnly: boolean;
  guestOk:  boolean;
}

interface FileState {
  // ── Navigation ────────────────────────────────────────────────────────────
  currentPath:  string;
  entries:      FileEntry[];
  loadingDir:   boolean;
  navError:     string;
  navHistory:   NavHistory;
  homePath:     string;
  /** Whether `homePath` has been read; until then it is only the "/" it starts as. */
  homeLoaded:   boolean;
  /** The file manager's root (config files.root): folders above it cannot be opened. */
  filesRoot:    string;
  loadHomePath: () => Promise<void>;

  // ── Preview ───────────────────────────────────────────────────────────────
  drawerEntry:  FileEntry | null;
  fileContent:  string;
  fileBinary:   boolean;
  saving:       boolean;
  saveMsg:      string;

  // ── Rename ────────────────────────────────────────────────────────────────
  /**
   * What the rename dialog is open for, in listing order: one entry opens the rename dialog,
   * several the batch rename dialog; empty when neither is open.
   */
  renameTargets: FileEntry[];
  /** What "Wrap in new folder…" is open for, in listing order; empty when it is not open. */
  wrapTargets: FileEntry[];

  // ── Delete ────────────────────────────────────────────────────────────────
  deleteTargets: FileEntry[];

  // ── New folder ────────────────────────────────────────────────────────────
  creatingFolder: boolean;
  newFolderName:  string;

  // ── View / selection ──────────────────────────────────────────────────────
  viewMode:      ViewMode;
  /** Show dotfiles. Off by default, and remembered across sessions. */
  showHidden:    boolean;
  /** Name filter applied to the current directory's listing. */
  filterQuery:   string;
  selectedPaths: Set<string>;
  /**
   * Where a Shift+click range starts: the entry last clicked to select or toggle. Reset on
   * moving to another folder, and when the selection is cleared.
   */
  selectionAnchor: string | null;

  // ── Context menu ──────────────────────────────────────────────────────────
  ctxMenu: CtxMenu | null;

  // ── Upload ────────────────────────────────────────────────────────────────
  uploadItems: UploadItem[];

  // ── ChMod ─────────────────────────────────────────────────────────────────
  chmodTarget: FileEntry | null;
  chmodValue:  string;

  // ── Info ──────────────────────────────────────────────────────────────────
  infoTarget: FileEntry | null;

  // ── Archive ───────────────────────────────────────────────────────────────
  /** The compress or extract job shown in a dialog; it runs on the server either way. */
  archiveJob: { id: string; title: string } | null;

  // ── Clipboard / copy-move ────────────────────────────────────────────────
  clipboard:        { op: "copy" | "cut"; paths: string[] } | null;
  /** Shared progress state for long file operations: copy, move, and FLAC conversion. */
  opProgress: {
    title:  string;
    logs:   string[];
    done:   boolean;
    error:  string;
    /** 0–100 when the operation can report completion; absent when it can only log. */
    percent?: number;
    /** Set when the operation stopped on an existing output — runs it again, replacing. */
    onReplace?: () => void;
  } | null;

  // ── Folder sizes ─────────────────────────────────────────────────────────
  folderSizes: Record<string, string>;

  // ── Samba ─────────────────────────────────────────────────────────────────
  shares:             SambaShare[];
  /** Why the share list could not be read; "" when it could. */
  sharesError:        string;
  reloadingSmbd:      boolean;
  /** Which backend publishes shares, and whether it is ready and running. null until checked. */
  sambaBackend:       ShareBackend | null;
  /** null = not yet checked, true/false = backend ready to serve shares */
  sambaSetupPresent:  boolean | null;
  /** The last status check failed, so what is held may be out of date. */
  sambaStatusFailed:  boolean;
  sambaError:         string;

  // ── Cross-page navigation ─────────────────────────────────────────────────
  /** Set by stacksStore before navigating to /files; FilesPage reads + clears it on mount. */
  pendingNavigatePath: string | null;

  // ── File browser config ───────────────────────────────────────────────────
  fileBrowserConfig:     FileBrowserConfig;
  configLoaded:          boolean;
  /** Whether the settings were read. */
  loadFileBrowserConfig: () => Promise<boolean>;
  /**
   * Apply `patch` at once and save it. Refused, the fields it changed are put back (those
   * not changed again meanwhile) and a toast says so. Resolves to the reason it failed, or
   * null when it was saved.
   */
  saveFileBrowserConfig: (patch: Partial<FileBrowserConfig>) => Promise<string | null>;
  /**
   * Bookmark `path` as `name` (its folder name when blank); a path already bookmarked is
   * left as it is. Like the two below, resolves to why the save failed, or null.
   */
  addBookmark:           (path: string, name?: string) => Promise<string | null>;
  /** Remove the bookmark for `path`. The folder itself is untouched. */
  removeBookmark:        (path: string) => Promise<string | null>;
  /** Rename the bookmark for `path`; a blank name keeps the old one. */
  renameBookmark:        (path: string, name: string) => Promise<string | null>;
  updateLastPath:        (path: string) => void;

  // ── Init ──────────────────────────────────────────────────────────────────
  initialized: boolean;

  // ── Actions (setters) ─────────────────────────────────────────────────────
  /** Load the first folder: `startPath` when given, else the configured or home folder. */
  initialize:       (startPath?: string) => void;
  /**
   * List a folder and show it. With `navigation`, the folder becomes the one the user is
   * going to; without, it is a refresh, shown only while that folder is still the current
   * one and no other is being opened. `background` makes a refresh quiet: no loading state,
   * no error shown, and what is checked stays checked (a job finished; the user did nothing).
   * "superseded" when a newer navigation made this one moot: not a failure, so callers must
   * neither report it nor recover from it.
   *
   * A navigation to a folder held in the listing cache shows that listing at once and
   * answers "shown", then reads the folder again with `revalidate`: a background refresh
   * that, should the folder no longer be readable, says so in `navError`. With `validate`
   * (a configured start folder, which falls back to home when it cannot be opened) the
   * cached listing still shows at once, but the answer is that re-read's.
   */
  loadDirContent:   (path: string, opts?: {
    navigation?: boolean; background?: boolean; revalidate?: boolean; validate?: boolean;
    /** For a revalidation: the navigation it belongs to, whose end makes its answer moot. */
    token?: ListingToken;
  }) => Promise<ListingResult>;
  navigateTo:       (path: string) => Promise<void>;
  /** Go to the Home folder: the configured start path when set, else the user's home (see `homeFolder`). */
  goHome:           () => Promise<void>;
  goBack:           () => void;
  goForward:        () => void;

  // File ops
  openFile:         (entry: FileEntry) => Promise<void>;
  saveFile:         () => Promise<void>;
  /**
   * Rename `entry` to `newName` in its folder, then re-read the folder. Resolves to why the
   * server refused (the dialog shows it and stays open), or null once renamed.
   */
  renameEntry:      (entry: FileEntry, newName: string) => Promise<string | null>;
  /**
   * Rename several entries of the folder on screen at once. The server checks them all before
   * renaming any; if one fails while they run, it renames the done ones back where it can and
   * reports each. Resolves to null once all are renamed, else to what happened (see
   * BatchRenameFailure). The folder is read again either way.
   */
  renameEntries:    (renames: { entry: FileEntry; newName: string }[]) => Promise<BatchRenameFailure | null>;
  confirmDelete:    () => Promise<void>;
  setDeleteTargets: (entries: FileEntry[]) => void;
  commitNewFolder:  () => Promise<void>;
  /**
   * Make a new folder `name` beside `entries` and move them into it. The folder is made
   * only if no entry has that name (the server refuses one already there); resolves to why it
   * could not be made, or null once it is, the move then running as any move does, with its
   * progress dialog. A move that fails part-way leaves the folder with what was moved.
   */
  wrapInFolder:     (entries: FileEntry[], name: string, isCancelled?: () => boolean) => Promise<string | null>;
  handleUpload:     (files: FileList | null) => void;
  /** Abort the file in flight and skip the rest of the batch. */
  cancelUpload:     () => void;
  handleChmod:      () => Promise<void>;
  /** Zip `paths` into the current folder, as a server job. */
  compress:         (paths: string[]) => Promise<void>;
  /** Extract `entry` into a new folder in `dest` (the current folder by default), as a server job. */
  extract:          (entry: FileEntry, dest?: string) => Promise<void>;

  // Clipboard / copy-move
  setClipboard:          (op: "copy" | "cut", paths: string[]) => void;
  clearClipboard:        () => void;
  pasteClipboard:        (destination: string) => Promise<void>;
  /**
   * Copy or move `paths` into `destination` as the server's streamed copy and move do (the
   * paste's way, with its progress dialog and its handling of names already there), then
   * re-read what changed. Resolves to whether it all went through.
   */
  transfer:              (op: "copy" | "move", paths: string[], destination: string) => Promise<boolean>;
  /** Work out a folder's size; resolves to whether it was worked out (the size is kept in folderSizes). */
  calculateFolderSize:   (path: string) => Promise<boolean>;
  setOpProgress:   (v: FileState["opProgress"]) => void;
  /**
   * Say that `folders` changed elsewhere (a folder made in a dialog, say): what is kept of them
   * is forgotten, and the one on screen is read again. `moved` are folders moved or deleted,
   * whose insides are forgotten too.
   */
  refreshFolders:  (folders: string[], moved?: string[]) => Promise<void>;
  convertFlac:       (path: string, overwrite?: boolean) => Promise<void>;
  convertFlacFolder: (path: string) => Promise<void>;

  // Samba. The changes resolve true when the server took them; else sambaError says why.
  loadShares:       () => Promise<void>;
  checkSambaSetup:  () => Promise<void>;
  doSambaSetup:     () => Promise<boolean>;
  doSambaUnpatch:   () => Promise<boolean>;
  doSambaRebuild:   () => Promise<boolean>;
  addShare:         (share: NewShare) => Promise<boolean>;
  removeShare:      (name: string) => Promise<boolean>;
  takeOverShare:    (name: string) => Promise<boolean>;
  editShare:        (name: string, patch: { comment?: string; readOnly?: boolean; guestOk?: boolean; browseable?: boolean }) => Promise<boolean>;
  reloadSmbd:       () => Promise<boolean>;

  // Selection
  /** Check `path` and toggle it, making it the anchor. */
  toggleSelect:    (path: string) => void;
  /** Check only `path` (a plain click), making it the anchor. */
  selectOnly:      (path: string) => void;
  /**
   * Shift+click on `path`: check the entries shown from the anchor to it, added to what is
   * checked with `add` (Ctrl+Shift+click). The anchor stays, as in Explorer.
   */
  selectRange:     (path: string, add: boolean) => void;
  toggleSelectAll: () => void;
  /** Uncheck everything. Not toggleSelectAll, which checks all when only some are checked. */
  clearSelection:  () => void;
  toggleShowHidden: () => void;
  setFilterQuery: (v: string) => void;

  // Setters
  setNavError:          (v: string) => void;
  /**
   * Refuse a path typed in the address bar that does not start with "/": the server would list
   * it from its working directory, and the breadcrumbs, built from "/", would then name other
   * folders than the one on screen. A folder still being opened is dropped, as it would be by
   * any newer path, so its answer does not move the page after this error. Only typed text is
   * held to this: a saved start folder or bookmark that is relative keeps working as before.
   */
  refusePath:           (path: string) => void;
  setDrawerEntry:       (e: FileEntry | null) => void;
  setFileContent:       (v: string) => void;
  setSaveMsg:           (v: string) => void;
  setRenameTargets:     (entries: FileEntry[]) => void;
  setWrapTargets:       (entries: FileEntry[]) => void;
  setDeleteTarget:      (e: FileEntry | null) => void; // kept for legacy single-item callers
  setCreatingFolder:    (v: boolean) => void;
  setNewFolderName:     (v: string) => void;
  setViewMode:          (v: ViewMode) => void;
  setCtxMenu:           (m: CtxMenu | null) => void;
  setUploadItems:       (items: UploadItem[]) => void;
  setChmodTarget:       (e: FileEntry | null) => void;
  setChmodValue:        (v: string) => void;
  setInfoTarget:        (e: FileEntry | null) => void;
  setArchiveJob:        (job: FileState["archiveJob"]) => void;
  setSambaError:        (v: string) => void;
  setPendingPath:       (path: string | null) => void;
}

/**
 * How a folder listing ended: shown, refused (the reason is in `navError`, unless it was a
 * background refresh), or overtaken by a folder opened since and dropped. Overtaken is no
 * failure: the folder opened later is the one shown, and nothing must fall back or warn on
 * its behalf.
 */
export type ListingResult = "shown" | "failed" | "superseded";

/** How a batch rename that did not fully go through ended. */
export interface BatchRenameFailure {
  error: string;
  /** The server's report on each rename, in the order sent; empty when it refused the batch before renaming any, or never answered. */
  results: BatchItemResult[];
  /** Nothing is left renamed: refused before it ran, or every rename done was put back. */
  rolledBack: boolean;
  /** No answer came (a lost connection): whether anything was renamed is not known. */
  unknown: boolean;
}

// ─── Upload state outside the store: an XHR is not state to render ────────────

/** The upload in progress, so Cancel can stop it. Outside the store: not state to render. */
const upload = new UploadControl();

/**
 * Upload one file chunk by chunk. Resolves with null once it is in place, or with the reason
 * it stopped — in which case the server's partial copy has been asked to go.
 */
function uploadFile(dir: string, file: File, onProgress: (loaded: number) => void): Promise<string | null> {
  const base = `/api/files/upload?path=${encodeURIComponent(dir)}&name=${encodeURIComponent(file.name)}&id=${newUploadId()}`;
  return uploadInChunks(base, file, onProgress, upload);
}

/**
 * Counts navigations, so the first load can tell whether the user has gone somewhere since
 * it began. Which answer is shown is `wantedPath`'s and `displayed`'s business.
 */
const listings = new ListingGate();

// ─── Compress / extract jobs ──────────────────────────────────────────────────

/** Jobs started here that are still running, and the folder each writes into. */
const archiveJobDirs = new Map<string, string>();
let unwatchArchiveJobs: (() => void) | null = null;

/**
 * Folders a job finished writing into, with when it last ended. A listing of one of these that
 * set off before that may have read the folder before the job's output was there -- a
 * navigation into it, or a refresh that answers after the job's own -- so when it is shown it
 * is followed by one refresh. Kept, not cleared once used: any number of older listings may
 * still be on their way. One entry per folder a job wrote into, so it stays small.
 */
const jobEndedIn = new Map<string, number>();
/** The listing on screen: its folder, and when that listing set off (on {@link nextReadMark}'s clock). */
let displayed = { path: "", startedAt: 0 };

/**
 * After a navigation that failed, the folder on screen stays. A refresh a job's end started
 * for it may have been dropped because that navigation began, so if a job wrote here after
 * the listing on screen set off, read it again. Background, so it yields to any later move.
 */
function catchUpOnScreen(): void {
  const files = useFileStore.getState();
  const here = files.currentPath;
  if (displayed.path === here && (jobEndedIn.get(here) ?? 0) > displayed.startedAt) {
    void files.loadDirContent(here, { background: true });
  }
}

/**
 * Show a started compress or extract job, and reload its folder when it ends, if that folder
 * is still the one on screen. Watched through the jobs store rather than the dialog, so the
 * listing catches up even when the dialog was closed while the job ran.
 */
function showArchiveJob(data: unknown, error: unknown, dest: string): void {
  const answer = readStartAnswer(data, error);
  if (!answer.started || !answer.job) {
    useToastStore.getState().push(answer.error ?? "The request failed", "error");
    return;
  }
  const job = answer.job;
  archiveJobDirs.set(job.id, dest);
  useFileStore.setState({ archiveJob: { id: job.id, title: job.title } });
  unwatchArchiveJobs ??= useJobsStore.subscribe(({ jobs }) => settleArchiveJobs(jobs));
  // A subscription hears only later changes. A small job can finish, and its end reach the
  // jobs store over the live stream, before the request that started it has answered; that
  // end was the only notification, so the state as it is now is checked once here.
  settleArchiveJobs(useJobsStore.getState().jobs);
}

/**
 * Mark the folder of each tracked job that has ended, and reload it if it is the one on screen.
 * The mark is for listings of it already on their way, which must not have the last word.
 */
function settleArchiveJobs(jobs: ReturnType<typeof useJobsStore.getState>["jobs"]): void {
  for (const [id, dir] of archiveJobDirs) {
    const status = jobs[id]?.status;
    if (!status || status === "running") continue;
    archiveJobDirs.delete(id);
    const files = useFileStore.getState();
    jobEndedIn.set(dir, nextReadMark());
    // Forgotten first, on screen or not: a read that set off before the job's end may answer
    // later, and must not put the folder as it was back in the cache.
    listingCache.invalidate(dir);
    if (files.currentPath === dir) void files.loadDirContent(dir, { background: true });
  }
  if (archiveJobDirs.size === 0) { unwatchArchiveJobs?.(); unwatchArchiveJobs = null; }
}

export const useFileStore = create<FileState>((set, get) => ({
  currentPath:  "/",
  entries:      [],
  loadingDir:   false,
  navError:     "",
  navHistory:   { stack: [], idx: -1 },
  homePath:     "/",
  homeLoaded:   false,
  filesRoot:    "/",

  loadHomePath: () => {
    homeRequest ??= (async () => {
      try {
        const { data } = await api.api.files.home.get();
        const { path, root } = (data as { path?: string; root?: string } | null) ?? {};
        if (path) set({ homePath: path, homeLoaded: true, ...(root ? { filesRoot: root } : {}) });
      } finally {
        homeRequest = null;
      }
    })();
    return homeRequest;
  },

  drawerEntry:  null,
  fileContent:  "",
  fileBinary:   false,
  saving:       false,
  saveMsg:      "",

  renameTargets: [],
  wrapTargets: [],

  deleteTargets: [],

  creatingFolder: false,
  newFolderName:  "",

  viewMode:      "list",
  showHidden:    readShowHidden(),
  filterQuery:   "",
  selectedPaths: new Set<string>(),
  selectionAnchor: null,

  ctxMenu: null,

  uploadItems: [],

  chmodTarget: null,
  chmodValue:  "",

  infoTarget: null,

  archiveJob: null,

  clipboard:        null,
  opProgress: null,
  folderSizes:      {},

  shares:             [],
  sharesError:        "",
  reloadingSmbd:      false,
  sambaSetupPresent:  null,
  sambaStatusFailed:  false,
  sambaBackend:       null,
  sambaError:         "",

  pendingNavigatePath: null,

  fileBrowserConfig: { startPath: "", persistLastPath: false, lastPath: "", bookmarks: [] },
  configLoaded: false,

  initialized: false,

  // ── Init ─────────────────────────────────────────────────────────────────

  initialize: (startPath) => {
    // A folder asked for by another page is the one shown, whether or not Files has been
    // opened before. Passed in rather than navigated to after this returns: the first load
    // below ends later, and its own navigation would land last and replace it.
    if (get().initialized) {
      if (!startPath) return;
      // Asked for again while that first load still runs: going there now would be undone
      // by it, so it is told instead, and goes there in place of (or after) its own choice.
      if (firstLoad) firstLoad.requested = startPath;
      else void get().navigateTo(startPath);
      return;
    }
    set({ initialized: true });

    const load: { requested?: string } = { requested: startPath };
    firstLoad = load;
    /** The folder asked for and not yet shown, if any; taking it marks it shown. */
    const takeRequested = (): string | undefined => {
      const path = load.requested;
      load.requested = undefined;
      return path;
    };
    const store = get();
    // Anything the user navigates to while this runs wins: the configured start folder and
    // the fallback home are only for a page nobody has moved on yet.
    const startedAt = listings.mark();
    const userMoved = () => !listings.current(startedAt);

    store.loadHomePath()
      .then(async () => {
        const { homePath } = get();

        await store.loadFileBrowserConfig();
        const asked = takeRequested();
        if (asked) return get().navigateTo(asked);
        const cfg = get().fileBrowserConfig;
        if (userMoved()) return;

        // Validate configured paths before navigating: attempt to list the directory; on
        // failure fall back to homePath and warn the user. Overtaken by a folder opened
        // meanwhile, it is neither a failure nor a reason to go home: that folder stays.
        const tryNavigate = async (path: string, label: string): Promise<boolean> => {
          // Validated: a listing kept from before shows at once, but only the server's answer
          // says the folder can still be opened.
          const result = await get().loadDirContent(path, { navigation: true, validate: true });
          if (result === "failed") {
            set({ navError: "" });
            useToastStore.getState().push(`Configured ${label} "${path}" is inaccessible — returning to home`, "error");
          }
          return result !== "failed";
        };

        if (cfg.persistLastPath && cfg.lastPath) {
          if (await tryNavigate(cfg.lastPath, "last path")) return;
        } else if (cfg.startPath) {
          if (await tryNavigate(cfg.startPath, "start path")) return;
        }
        return get().navigateTo(homePath);
      })
      .catch(() => {
        const asked = takeRequested();
        if (asked) return get().navigateTo(asked);
        if (!userMoved()) return get().navigateTo("/");
      })
      .finally(() => {
        if (firstLoad === load) firstLoad = null;
        // Asked for once this load had chosen where to go: shown after it, so it lands last.
        const late = takeRequested();
        if (late) void get().navigateTo(late);
      });

    void get().loadShares();
    void get().checkSambaSetup();
  },

  // ── Navigation ───────────────────────────────────────────────────────────

  loadDirContent: async (path, opts) => {
    // Not trimmed again: what comes here is a folder's name (a listed one, or typed text the
    // entry point has already trimmed once), and a name may end in a space, which "team /."
    // resolves to, and which trimming here would turn into another folder.
    const trimmed = normalizePath(path);
    if (!trimmed) return "failed";
    const navigation = opts?.navigation === true;
    const revalidate = !navigation && opts?.revalidate === true;
    const background = !navigation && (opts?.background === true || revalidate);
    /**
     * Stale once another navigation starts: an answer to this one (or to the revalidation of
     * the navigation it belongs to) is then not acted on.
     */
    const navToken = navigation ? listings.navigate() : (revalidate ? opts?.token ?? null : null);
    if (navigation) {
      const cached = listingCache.get(trimmed);
      if (cached) {
        // Shown at once, settling this navigation (and dropping any other on its way), then
        // read again in the background: the user sees the folder without waiting for it.
        wantedPath = null;
        showListing(trimmed, cached.entries, cached.readAt, false, true);
        set({ loadingDir: false });
        const check = get().loadDirContent(trimmed, { revalidate: true, token: navToken ?? undefined });
        if (!opts?.validate) { void check; return "shown"; }
        // A validation answers the navigation it was part of: once another has started (even
        // back to this same folder), its failure must not send the user elsewhere.
        const result = await check;
        return navToken && !listings.current(navToken) ? "superseded" : result;
      }
      wantedPath = trimmed;
    }
    /** The folder whose answer is shown now: the one being opened, else the one shown. */
    const target = () => wantedPath ?? get().currentPath;
    /**
     * Whether this answer, success or error, is the one to show. Shown, it settles the
     * navigation it answers, so later refreshes of that folder show again.
     */
    const owns = (): boolean => {
      if (trimmed !== target()) return false;
      if (wantedPath === trimmed) wantedPath = null;
      return true;
    };
    const startedAt = nextReadMark();
    // A background refresh has no loading state, so it neither sets nor holds one.
    if (!background) {
      dirRequestsInFlight.set(trimmed, (dirRequestsInFlight.get(trimmed) ?? 0) + 1);
      set({ loadingDir: true });
    }
    try {
      const { data, error } = await api.api.files.list.get({ query: { path: trimmed } });
      // Kept whether or not it is shown: a folder passed through on the way elsewhere opens
      // at once next time. A folder that cannot be read is no longer kept at all.
      const listed = error ? null : sortEntries(data as unknown as FileEntry[]);
      if (listed) listingCache.set(trimmed, listed, startedAt);
      // A newer listing that did read it stays: this failure is older news.
      else listingCache.failed(trimmed, startedAt);
      // Another navigation started since, even back to this same folder: this one is over.
      // Checked before owns(), which would settle the newer navigation's folder on its behalf
      // and leave that one's own answer with nowhere to show.
      if (navToken && !listings.current(navToken)) return "superseded";
      if (!owns()) return "superseded";
      if (!listed) {
        const reason = (error?.value as { error?: string } | undefined)?.error ?? `Cannot open "${trimmed}"`;
        // A folder shown from the cache that can no longer be read: say so, as opening it would.
        if (revalidate) set({ navError: reason });
        if (background) return "failed";
        set({ navError: reason });
        catchUpOnScreen();
        return "failed";
      }
      // A newer listing of this same folder is already on screen (a job's refresh that
      // answered first): this older answer read the folder earlier and must not replace it.
      if (displayed.path === trimmed && displayed.startedAt > startedAt) return "shown";
      showListing(trimmed, listed, startedAt, background, navigation);
      // A job that wrote here ended after this listing set off: read the folder once more.
      // The refresh is dropped like any other if the user has moved on by the time it returns.
      if ((jobEndedIn.get(trimmed) ?? 0) > startedAt) void get().loadDirContent(trimmed, { background: true });
      return "shown";
    } catch (e) {
      if (navToken && !listings.current(navToken)) return "superseded";
      if (!owns()) return "superseded";
      if (!background) { set({ navError: String(e) }); catchUpOnScreen(); }
      return "failed";
    } finally {
      if (!background) {
        const left = (dirRequestsInFlight.get(trimmed) ?? 1) - 1;
        if (left > 0) dirRequestsInFlight.set(trimmed, left);
        else dirRequestsInFlight.delete(trimmed);
        // The folder to show is still being listed: its own answer clears this.
        if (!dirRequestsInFlight.has(target())) set({ loadingDir: false });
      }
    }
  },

  navigateTo: async (path) => { await openFolder(path); },

  goHome: async () => {
    // Home takes the navigation before it waits for anything: the first load then leaves
    // the folder to it, and a folder opened while it waits wins over it.
    listings.navigate();
    let mine = listings.mark();
    // Before the settings have loaded the start path is not known yet. The first load's own
    // request is waited on if it is still running.
    if (!get().configLoaded) await get().loadFileBrowserConfig();
    // Only blank is tested for: a saved path is a folder's exact name (the settings dialog
    // trims what is typed), and one ending in a space must not open its unspaced sibling.
    const startPath = get().fileBrowserConfig.startPath;
    if (startPath.trim()) {
      if (!listings.current(mine)) return;
      // A start path that is gone, or no longer allowed, leaves Home at the home folder.
      if (await openFolder(startPath, { validate: true }) !== "failed") return;
      set({ navError: "" });
      useToastStore.getState().push(`Configured start path "${startPath}" is inaccessible — returning to home`, "error");
      mine = listings.mark();
    }
    if (!get().homeLoaded) await get().loadHomePath().catch(() => {});
    if (!listings.current(mine)) return;
    return get().navigateTo(get().homePath);
  },

  goBack: () => {
    const { navHistory, loadDirContent } = get();
    if (navHistory.idx <= 0) return;
    const newIdx = navHistory.idx - 1;
    const target = navHistory.stack[newIdx];
    if (target !== undefined) void loadDirContent(target, { navigation: true });
    set({ navHistory: { ...navHistory, idx: newIdx } });
  },

  goForward: () => {
    const { navHistory, loadDirContent } = get();
    if (navHistory.idx >= navHistory.stack.length - 1) return;
    const newIdx = navHistory.idx + 1;
    const target = navHistory.stack[newIdx];
    if (target !== undefined) void loadDirContent(target, { navigation: true });
    set({ navHistory: { ...navHistory, idx: newIdx } });
  },

  loadShares: async () => {
    // Load all shares (our + external) for display in the file browser.
    const fallback = "Could not read the shares";
    try {
      const { data, error } = await (api.api.samba as unknown as { "all-shares": { get: () => Promise<ShareAnswer> } })["all-shares"].get();
      if (Array.isArray(data)) set({ shares: data as SambaShare[], sharesError: "" });
      else set({ sharesError: (error?.value as { error?: string } | undefined)?.error ?? fallback });
    } catch {
      set({ sharesError: fallback });
    }
  },

  checkSambaSetup: async () => {
    try {
      const { data } = await (api.api.samba as unknown as { "setup-status": { get: () => Promise<ShareAnswer> } })["setup-status"].get();
      const d = data as (Partial<ShareBackend> & { present?: boolean }) | null;
      // No answer is not "not set up": what was last known is kept, and marked as doubtful.
      if (!d || typeof d !== "object" || !("present" in d)) return set({ sambaStatusFailed: true });
      set({
        sambaStatusFailed: false,
        sambaSetupPresent: d.present ?? false,
        sambaBackend: {
          provider:     d.provider     ?? null,
          providerName: d.providerName,
          capabilities: d.capabilities,
          ready:        d.ready        ?? d.present ?? false,
          detail:       d.detail       ?? "",
          fixable:      d.fixable      ?? false,
          installed:    d.installed    ?? false,
          active:       d.active       ?? false,
          enabled:      d.enabled      ?? null,
        },
      });
    } catch {
      set({ sambaStatusFailed: true });
    }
  },

  doSambaSetup: async () => {
    const done = await sambaChange(set, () =>
      (api.api.samba as unknown as { setup: { post: () => Promise<ShareAnswer> } }).setup.post(), "Setup failed");
    if (done) set({ sambaSetupPresent: true });
    return done;
  },

  doSambaUnpatch: async () => {
    const done = await sambaChange(set, () =>
      (api.api.samba as unknown as { setup: { delete: () => Promise<ShareAnswer> } }).setup.delete(), "Unpatch failed");
    if (done) set({ sambaSetupPresent: false });
    return done;
  },

  doSambaRebuild: () => sambaChange(set, () =>
    (api.api.samba as unknown as { rebuild: { post: () => Promise<ShareAnswer> } }).rebuild.post(), "Rebuild failed"),

  // ── File ops ─────────────────────────────────────────────────────────────

  openFile: async (entry) => {
    set({ drawerEntry: entry, fileContent: "", fileBinary: false, saveMsg: "" });
    try {
      const { data } = await api.api.files.read.get({ query: { path: entry.path } });
      if (data) {
        const d = data as unknown as { content: string; binary: boolean };
        set({ fileBinary: d.binary, fileContent: d.binary ? "" : d.content });
      }
    } catch { /* show download-only */ }
  },

  saveFile: async () => {
    const { drawerEntry, fileContent } = get();
    if (!drawerEntry) return;
    set({ saving: true, saveMsg: "" });
    try {
      const { error } = await api.api.files.write.put({ path: drawerEntry.path, content: fileContent });
      set({ saveMsg: error ? "Error saving" : "Saved" });
    } catch {
      set({ saveMsg: "Error saving" });
    } finally {
      set({ saving: false });
    }
  },

  renameEntry: async (entry, newName) => {
    // The folder the entry is in, from its own path: the page may have moved on meanwhile.
    const folder = parentPath(entry.path);
    let failure: string | null = null;
    /** Whether the answer says for certain that nothing was renamed (one of the route's refusals). */
    let refused = false;
    try {
      const { error } = await api.api.files.rename.post({ from: entry.path, to: joinName(folder, newName) });
      if (error) {
        const status = (error as { status?: number }).status ?? 0;
        const body = error.value as { error?: unknown } | null;
        refused = PREFLIGHT_REFUSALS.has(status) && typeof body?.error === "string";
        failure = refused
          ? answerError(error.value, `Could not rename "${entry.name}"`)
          : uncertainRename(entry.name);
      }
    } catch {
      failure = uncertainRename(entry.name);
    }
    // Read again unless the route said it renamed nothing: a lost answer, or one from a layer in
    // front, may come after the rename went through, and the folder must not keep the old name.
    if (!refused) await refreshAfterChange([folder], entry.isDir ? [entry.path] : []);
    return failure;
  },

  renameEntries: async (renames) => {
    if (renames.length === 0) return null;
    const folder = parentPath(renames[0]!.entry.path);
    let failure: BatchRenameFailure | null = null;
    try {
      const { error } = await api.api.files["rename-batch"].post({
        renames: renames.map(r => ({ from: r.entry.path, to: joinName(folder, r.newName) })),
      });
      if (error) {
        const body = error.value as { error?: unknown; results?: BatchItemResult[]; rolledBack?: boolean } | null;
        const status = (error as { status?: number }).status ?? 0;
        const hasReport = Array.isArray(body?.results);
        // The route refuses a batch before renaming any with one of these, and no report.
        const refusedBeforeRun = PREFLIGHT_REFUSALS.has(status) && !hasReport;
        if (typeof body?.error !== "string" || (!hasReport && !refusedBeforeRun)) {
          // Not an answer of ours: the connection failed (Eden reports that as a bare 503), or
          // a layer in front answered (a proxy's 502, even with an `error` of its own), maybe
          // after the batch ran. Nothing says what the server did.
          failure = unknownOutcome();
        } else {
          const results = Array.isArray(body.results) ? body.results : [];
          failure = {
            error: body.error,
            results,
            // A refusal with no report renamed nothing.
            rolledBack: results.length === 0 || body.rolledBack === true,
            unknown: false,
          };
        }
      }
    } catch {
      failure = unknownOutcome();
    }
    // Re-read even after a failure: a rename that could not be undone left the folder changed.
    await refreshAfterChange([folder], renames.filter(r => r.entry.isDir).map(r => r.entry.path));
    return failure;
  },

  confirmDelete: async () => {
    const { deleteTargets, currentPath } = get();
    if (!deleteTargets.length) return;
    const results: (string | null)[] = await Promise.all(deleteTargets.map(e => api.api.files.delete.delete({ path: e.path })
      .then(r => r.error ? ((r.error.value as { error?: string })?.error ?? `Could not delete ${e.name}`) : null)
      .catch(() => "Connection lost")));
    const failures = results.filter((m): m is string => m !== null);
    if (failures.length) {
      const detail = failures.length === 1 ? failures[0]! : `${failures.length} items were not deleted. ${failures[0]}`;
      useToastStore.getState().push(detail, "error");
    }
    // Folders deleted take whatever was kept of the folders inside them along.
    await refreshAfterChange([currentPath], deleteTargets.filter(e => e.isDir).map(e => e.path));
    set({ deleteTargets: [], selectedPaths: new Set() });
  },

  wrapInFolder: async (entries, name, isCancelled) => {
    if (entries.length === 0) return "Nothing to wrap";
    const folder = parentPath(entries[0]!.path);
    const target = joinName(folder, name);
    // Never the new folder itself, nor an entry of another folder.
    const paths = entries.filter(e => parentPath(e.path) === folder && e.path !== target).map(e => e.path);
    if (paths.length === 0) return "Nothing to wrap";
    try {
      const { error } = await api.api.files.mkdir.post({ path: target, exclusive: true });
      if (error) {
        const status = (error as { status?: number }).status ?? 0;
        const body = error.value as { error?: unknown } | null;
        // One of the route's own refusals: nothing was made.
        if (PREFLIGHT_REFUSALS.has(status) && typeof body?.error === "string") return answerError(error.value, `Could not make "${name}"`);
        return await uncertainFolder(folder, name);
      }
    } catch {
      return await uncertainFolder(folder, name);
    }
    // The folder is made: shown now, whether or not the move manages to start.
    void refreshAfterChange([folder]);
    // Dismissed while the folder was being made: nothing is moved into it.
    if (isCancelled?.()) return wrapCancelledMessage(name);
    // Another copy or move started meanwhile (a paste from the listing): the progress dialog is
    // one for both, so this one does not start under it. The folder stays, empty.
    const running = get().opProgress;
    if (running && !running.done) return `"${name}" was made, but another copy or move is running, so nothing was moved into it. Move the entries once it has finished.`;
    void get().transfer("move", paths, target);
    return null;
  },

  commitNewFolder: async () => {
    const { newFolderName, currentPath, loadDirContent } = get();
    if (!newFolderName.trim()) { set({ creatingFolder: false }); return; }
    const path = (currentPath.endsWith("/") ? currentPath : currentPath + "/") + newFolderName.trim();
    try {
      const { error } = await api.api.files.mkdir.post({ path });
      if (!error) await loadDirContent(currentPath);
    } catch { /* ignore */ }
    set({ creatingFolder: false, newFolderName: "" });
  },

  handleUpload: (files) => {
    if (!files?.length) return;
    const fileArray  = Array.from(files);
    const uploadPath = get().currentPath;
    set({ uploadItems: fileArray.map(f => ({ name: f.name, loaded: 0, total: f.size, done: false, error: false })) });
    upload.reset();

    const update = (i: number, patch: Partial<UploadItem>) =>
      set((s) => ({ uploadItems: s.uploadItems.map((it, j) => j === i ? { ...it, ...patch } : it) }));

    void (async () => {
      for (const [i, file] of fileArray.entries()) {
        if (upload.cancelled) { update(i, { done: true, error: true, message: "Cancelled" }); continue; }
        const failure = await uploadFile(uploadPath, file, loaded => update(i, { loaded }));
        update(i, failure ? { done: true, error: true, message: failure } : { done: true, loaded: file.size });
      }
      void get().loadDirContent(uploadPath);
      // Close on its own only when everything went through; otherwise leave the reasons on
      // screen until the user dismisses them.
      const finished = get().uploadItems;
      if (finished.every(it => !it.error)) {
        // Clear only this batch. A new upload started inside the 800 ms window installs its
        // own array, and an unconditional clear would wipe its progress rows mid-upload.
        // Reference identity is enough: a finished batch receives no more updates, so its
        // array is unchanged until the timer fires unless another batch has replaced it.
        setTimeout(() => { if (get().uploadItems === finished) set({ uploadItems: [] }); }, 800);
      }
    })();
  },

  cancelUpload: () => {
    upload.cancel();
  },

  handleChmod: async () => {
    const { chmodTarget, chmodValue, currentPath, loadDirContent } = get();
    if (!chmodTarget) return;
    try {
      const { error } = await api.api.files.chmod.post({ path: chmodTarget.path, mode: chmodValue });
      if (!error) { await loadDirContent(currentPath); set({ chmodTarget: null }); }
    } catch { /* ignore */ }
  },

  compress: async (paths) => {
    if (!paths.length) return;
    const dest = get().currentPath;
    const { data, error } = await api.api.files.compress.post({ paths, dest });
    showArchiveJob(data, error, dest);
  },

  extract: async (entry, dest) => {
    // Spelled as currentPath is (no trailing slash, no doubled ones), so the refresh when the
    // job ends recognises "/data/" from the picker as the "/data" on screen.
    const target = normalizePath(dest ?? get().currentPath);
    const { data, error } = await api.api.files.extract.post({ path: entry.path, dest: target });
    showArchiveJob(data, error, target);
  },

  // ── Clipboard / copy-move ────────────────────────────────────────────────

  /** Store a set of paths in the clipboard for a subsequent copy or cut operation. */
  setClipboard: (op, paths) => set({ clipboard: { op, paths } }),

  /** Clear the clipboard state. */
  clearClipboard: () => set({ clipboard: null }),

  /** Paste what the clipboard holds into `destination`: a copy, or a move for what was cut. */
  pasteClipboard: async (destination) => {
    const { clipboard } = get();
    if (!clipboard) return;
    const done = await get().transfer(clipboard.op === "copy" ? "copy" : "move", clipboard.paths, destination);
    // What was cut is pasted once: the clipboard empties when the move went through.
    if (done && clipboard.op === "cut" && get().clipboard === clipboard) set({ clipboard: null });
  },

  transfer: async (op, paths, destination) => {
    if (paths.length === 0) return false;
    const title = op === "copy" ? `Copying ${paths.length} item(s)…` : `Moving ${paths.length} item(s)…`;
    set({ opProgress: { title, logs: [], done: false, error: "" } });

    type SSEEvent = { data: { log?: string; ok?: boolean; error?: string; end?: boolean } };
    /** What the stream has said so far. */
    const heard: TransferHeard = { ok: false, errors: [], end: false };
    const finish = (error = "") => set((s) => ({ opProgress: s.opProgress ? { ...s.opProgress, done: true, error } : null }));
    /** Re-read what changed: the destination, and for a move the folders taken from (and those moved). */
    const refresh = () => {
      const moved = op === "move" ? paths : [];
      // What lands in the destination keeps its name there, and may merge into a folder of
      // that name already there (cp -r does): whatever was kept inside those is out of date.
      const landed = paths.map(p => joinName(destination, p.slice(p.lastIndexOf("/") + 1)));
      return refreshAfterChange([destination, ...moved.map(parentPath)], [...moved, ...landed]);
    };

    try {
      const endpoint = op === "copy"
        ? (api.api.files as unknown as { copy: { post: (b: { sources: string[]; destination: string }) => Promise<{ data: unknown; error: unknown }> } }).copy
        : (api.api.files as unknown as { move: { post: (b: { sources: string[]; destination: string }) => Promise<{ data: unknown; error: unknown }> } }).move;

      const { data, error } = await endpoint.post({ sources: paths, destination });
      if (error) {
        const { status, value } = error as { status?: number; value?: { error?: string } };
        // A refused stream's own message does not reach here (Eden reads an error's body as
        // JSON); 409 is the routes' refusal of a destination that is not a folder now.
        finish(value?.error ?? (status === 409 ? "The destination is not a folder, or no longer exists" : "Request failed"));
        return false;
      }
      if (!data) { finish("No stream received"); return false; }

      for await (const event of data as AsyncIterable<SSEEvent>) {
        const m = event.data;
        if (!m) continue;
        if (m.log !== undefined) {
          set((s) => ({ opProgress: s.opProgress ? { ...s.opProgress, logs: [...s.opProgress.logs, m.log!] } : null }));
        }
        // An error is about one source (one skipped, or the step that stopped it): it is kept
        // and shown in the log, and the stream read on. Only `end` (or the stream closing) ends it.
        if (m.error !== undefined) {
          heard.errors.push(m.error);
          set((s) => ({ opProgress: s.opProgress ? { ...s.opProgress, logs: [...s.opProgress.logs, `Error: ${m.error}`] } : null }));
        }
        if (m.ok) heard.ok = true;
        if (m.end) { heard.end = true; break; }
      }
      return await conclude(false);
    } catch (err) {
      // The stream broke while being read. What it had said already still stands (a success,
      // or the server's own errors); only with nothing said is the outcome unknown.
      return await conclude(true, err instanceof Error ? err.message : String(err));
    }

    /**
     * End the operation with what the stream said (see transferOutcome). A success re-reads the
     * folders before the dialog says Done; anything else says so at once, the folders being
     * forgotten and re-read meanwhile, so the dialog never waits on that listing.
     */
    async function conclude(broken: boolean, reason?: string): Promise<boolean> {
      const outcome = transferOutcome(op, heard, broken, reason);
      if (outcome.ok) {
        if (op === "move") dropFromCutClipboard(paths);
        await refresh().catch(() => {});
        finish();
        return true;
      }
      void refresh().catch(() => {});
      finish(outcome.error);
      return false;
    }
  },

  /** Fetch folder size via `du -sh` and cache the result in `folderSizes`. */
  calculateFolderSize: async (path) => {
    try {
      const { data } = await (api.api.files as unknown as { size: { get: (q: { query: { path: string } }) => Promise<{ data: unknown }> } }).size.get({ query: { path } });
      const size = (data as { size?: string } | null)?.size;
      if (!size) return false;
      set((s) => ({ folderSizes: { ...s.folderSizes, [path]: size } }));
      return true;
    } catch {
      return false;
    }
  },

  /** Directly set (or clear) the copy/move progress dialog state. */
  setOpProgress: (v) => set({ opProgress: v }),

  refreshFolders: (folders, moved) => refreshAfterChange(folders, moved),

  /** Convert every FLAC in a folder, streaming per-file progress into the shared dialog. */
  convertFlacFolder: async (path) => {
    const name = path.split("/").pop() || path;
    set({ opProgress: { title: `Converting FLACs in ${name}…`, logs: [], done: false, error: "", percent: 0 } });

    type SSEEvent = { data: { log?: string; ok?: boolean; error?: string; progress?: number } };
    const patch = (p: Partial<NonNullable<FileState["opProgress"]>>) =>
      set((s) => ({ opProgress: s.opProgress ? { ...s.opProgress, ...p } : null }));

    try {
      const endpoint = (api.api.files as unknown as {
        "convert-folder": { post: (b: { path: string }) => Promise<{ data: unknown; error: unknown }> };
      })["convert-folder"];

      const { data, error } = await endpoint.post({ path });
      if (error) {
        patch({ done: true, error: (error as { value?: { error?: string } }).value?.error ?? "Request failed", percent: undefined });
        return;
      }
      if (!data) { patch({ done: true, error: "No stream received", percent: undefined }); return; }

      for await (const event of data as AsyncIterable<SSEEvent>) {
        const m = event.data;
        if (!m) continue;
        if (m.progress !== undefined) patch({ percent: m.progress });
        else if (m.log !== undefined) set((s) => ({ opProgress: s.opProgress ? { ...s.opProgress, logs: [...s.opProgress.logs, m.log!] } : null }));
        else if (m.ok)                { await refreshAfterChange([path, parentPath(path)]); patch({ done: true, percent: 100 }); }
        else if (m.error)             patch({ done: true, error: m.error, percent: undefined });
      }
    } catch (err) {
      patch({ done: true, error: err instanceof Error ? err.message : String(err), percent: undefined });
    }
  },

  /**
   * Convert a FLAC to MP3, streaming ffmpeg's progress into the shared operation dialog.
   *
   * `overwrite` is opt-in: the server refuses when the .mp3 already exists, and the caller
   * re-invokes with it set only after the user has agreed to replace the file.
   */
  convertFlac: async (path, overwrite) => {
    const name = path.split("/").pop() ?? path;
    set({ opProgress: { title: `Converting ${name} → MP3…`, logs: [], done: false, error: "", percent: 0 } });

    type SSEEvent = { data: { log?: string; ok?: boolean; error?: string; progress?: number; conflict?: boolean } };
    const patch = (p: Partial<NonNullable<FileState["opProgress"]>>) =>
      set((s) => ({ opProgress: s.opProgress ? { ...s.opProgress, ...p } : null }));

    try {
      const endpoint = (api.api.files as unknown as {
        convert: { post: (b: { path: string; overwrite?: boolean }) => Promise<{ data: unknown; error: unknown }> };
      }).convert;

      const { data, error } = await endpoint.post({ path, overwrite });
      if (error) {
        patch({ done: true, error: (error as { value?: { error?: string } }).value?.error ?? "Request failed" });
        return;
      }
      if (!data) {
        patch({ done: true, error: "No stream received" });
        return;
      }

      for await (const event of data as AsyncIterable<SSEEvent>) {
        const m = event.data;
        if (!m) continue;
        if (m.progress !== undefined)   patch({ percent: m.progress });
        else if (m.log !== undefined)   set((s) => ({ opProgress: s.opProgress ? { ...s.opProgress, logs: [...s.opProgress.logs, m.log!] } : null }));
        else if (m.ok)                  { await refreshAfterChange([parentPath(path)]); patch({ done: true, percent: 100 }); }
        else if (m.error) {
          patch({
            done:  true,
            error: m.error,
            // Offer the replace only for a conflict — every other failure is not something
            // re-running with overwrite would fix.
            percent:   undefined,
            onReplace: m.conflict ? () => { void get().convertFlac(path, true); } : undefined,
          });
        }
      }
    } catch (err) {
      patch({ done: true, error: err instanceof Error ? err.message : String(err) });
    }
  },

  // ── File browser config ───────────────────────────────────────────────────

  loadFileBrowserConfig: () => {
    // Asked for again while a read is on its way (Home pressed during the first load), the
    // same read is waited on rather than a second one sent.
    configRequest ??= inTurn(async () => {
      try {
        const { data } = await configApi().get();
        if (data) {
          const read = data as FileBrowserConfig;
          // Saves asked for since have yet to be sent: they stay on top of what was read.
          confirmedConfig = read;
          set({ fileBrowserConfig: withChanges(read, pendingChanges), configLoaded: true });
          return true;
        }
      } catch { /* told by the answer */ } finally {
        configRequest = null;
      }
      return false;
    });
    return configRequest;
  },

  saveFileBrowserConfig: (patch) => commitConfigChange({
    apply: (config) => ({ ...config, ...patch }),
    send:  () => configApi().patch(patch),
  }),

  addBookmark: async (path, name) => {
    if (get().fileBrowserConfig.bookmarks.some(b => b.path === path)) return null;
    const added = { name: name?.trim() || bookmarkLabel(path), path };
    return commitConfigChange({
      apply: (config) => config.bookmarks.some(b => b.path === path)
        ? config
        : { ...config, bookmarks: [...config.bookmarks, added] },
      send: () => configApi().bookmarks.post(added),
    });
  },

  removeBookmark: async (path) => {
    if (!get().fileBrowserConfig.bookmarks.some(b => b.path === path)) return null;
    return commitConfigChange({
      apply: (config) => ({ ...config, bookmarks: config.bookmarks.filter(b => b.path !== path) }),
      send:  () => configApi().bookmarks.delete(undefined, { query: { path } }),
    });
  },

  renameBookmark: async (path, name) => {
    const trimmed = name.trim();
    const current = get().fileBrowserConfig.bookmarks.find(b => b.path === path);
    if (!trimmed || !current || current.name === trimmed) return null;
    return commitConfigChange({
      apply: (config) => ({ ...config, bookmarks: config.bookmarks.map(b => b.path === path ? { ...b, name: trimmed } : b) }),
      send:  () => configApi().bookmarks.patch({ name: trimmed, path }),
    });
  },

  updateLastPath: debounce((path: string) => {
    const { fileBrowserConfig, saveFileBrowserConfig } = get();
    if (fileBrowserConfig.persistLastPath) {
      void saveFileBrowserConfig({ lastPath: path });
    }
  }, 500),

  // ── Samba ─────────────────────────────────────────────────────────────────

  addShare: async (share) => {
    if (!share.name.trim() || !share.path.trim()) return false;
    const done = await sambaChange(set, () => api.api.samba.shares.post(share), "Failed to add share");
    if (done) await get().loadShares();
    return done;
  },

  removeShare: async (name) => {
    const done = await sambaChange(set, () => api.api.samba.shares({ name }).delete(), "Failed to remove share");
    if (done) await get().loadShares();
    return done;
  },

  takeOverShare: async (name) => {
    const sambaShares = api.api.samba.shares as unknown as {
      "take-over": (params: { name: string }) => { post: () => Promise<ShareAnswer> };
    };
    const done = await sambaChange(set, () => sambaShares["take-over"]({ name }).post(), "Failed to migrate share");
    if (done) await get().loadShares();
    return done;
  },

  editShare: async (name, patch) => {
    const done = await sambaChange(set, () => api.api.samba.shares({ name }).patch(patch), "Failed to update share");
    if (done) await get().loadShares();
    return done;
  },

  reloadSmbd: async () => {
    set({ reloadingSmbd: true });
    const done = await sambaChange(set, () => api.api.samba.reload.post(), "Reload failed");
    set({ reloadingSmbd: false });
    return done;
  },

  // ── Selection ─────────────────────────────────────────────────────────────

  toggleSelect: (path) => {
    set((s) => {
      const next = new Set(s.selectedPaths);
      next.has(path) ? next.delete(path) : next.add(path);
      return { selectedPaths: next, selectionAnchor: path };
    });
  },

  selectOnly: (path) => set({ selectedPaths: new Set([path]), selectionAnchor: path }),

  selectRange: (path, add) => {
    set((s) => ({
      selectedPaths: rangeSelection(visibleEntries(s.entries, s.showHidden, s.filterQuery), s.selectionAnchor, path, s.selectedPaths, add),
      // A range with no anchor shown starts at the entry clicked, which becomes the anchor.
      selectionAnchor: s.selectionAnchor !== null && visibleEntries(s.entries, s.showHidden, s.filterQuery).some(e => e.path === s.selectionAnchor)
        ? s.selectionAnchor : path,
    }));
  },

  clearSelection: () => set({ selectedPaths: new Set<string>(), selectionAnchor: null }),

  toggleSelectAll: () => {
    set((s) => {
      // Scoped to visible entries: selecting a dotfile the user cannot see would leave
      // them holding a selection they have no way to inspect or clear.
      const visible = visibleEntries(s.entries, s.showHidden, s.filterQuery);
      const allSelected = visible.length > 0 && visible.every(e => s.selectedPaths.has(e.path));
      return { selectedPaths: allSelected ? new Set<string>() : new Set(visible.map(e => e.path)) };
    });
  },

  toggleShowHidden: () => {
    set((s) => {
      const showHidden = !s.showHidden;
      try { localStorage.setItem(SHOW_HIDDEN_KEY, showHidden ? "1" : "0"); } catch { /* storage disabled */ }
      // Drop any selected dotfile on the way out, so hiding cannot strand a selection.
      const keep = new Set(visibleEntries(s.entries, showHidden, s.filterQuery).map(e => e.path));
      return {
        showHidden,
        selectedPaths: new Set([...s.selectedPaths].filter(p => keep.has(p))),
      };
    });
  },

  /**
   * Filter the current directory's listing by name.
   *
   * Selection is pruned to what survives the filter, for the same reason hiding dotfiles
   * prunes it: a selected entry the user cannot see is one they cannot inspect or clear,
   * and the next bulk action would silently include it.
   */
  setFilterQuery: (filterQuery) => {
    set((s) => {
      const keep = new Set(visibleEntries(s.entries, s.showHidden, filterQuery).map(e => e.path));
      return {
        filterQuery,
        selectedPaths: new Set([...s.selectedPaths].filter(p => keep.has(p))),
      };
    });
  },

  // ── Setters ───────────────────────────────────────────────────────────────

  setNavError:          (navError)     => set({ navError }),
  refusePath: (path) => {
    wantedPath = null;
    listings.navigate();
    set({ navError: `Cannot open "${path}": a path starts with /` });
    // The folder that was being opened is no longer wanted: "Loading…" stays only for a
    // listing of the folder on screen.
    if (!dirRequestsInFlight.has(get().currentPath)) set({ loadingDir: false });
    catchUpOnScreen();
  },
  setDrawerEntry:       (drawerEntry)  => set({ drawerEntry }),
  setFileContent:       (fileContent)  => set({ fileContent }),
  setSaveMsg:           (saveMsg)      => set({ saveMsg }),
  setRenameTargets:     (renameTargets) => set({ renameTargets }),
  setWrapTargets:       (wrapTargets) => set({ wrapTargets }),
  setDeleteTarget:      (e) => set({ deleteTargets: e ? [e] : [] }),
  setDeleteTargets:     (deleteTargets) => set({ deleteTargets }),
  setCreatingFolder:    (creatingFolder) => set({ creatingFolder }),
  setNewFolderName:     (newFolderName)  => set({ newFolderName }),
  setViewMode:          (viewMode)     => set({ viewMode }),
  setCtxMenu:           (ctxMenu)      => set({ ctxMenu }),
  setUploadItems:       (uploadItems)  => set({ uploadItems }),
  setChmodTarget:       (chmodTarget)  => set({ chmodTarget }),
  setChmodValue:        (chmodValue)   => set({ chmodValue }),
  setInfoTarget:        (infoTarget)   => set({ infoTarget }),
  setArchiveJob:        (archiveJob)    => set({ archiveJob }),
  setSambaError:        (sambaError)   => set({ sambaError }),
  setPendingPath:       (path)         => set({ pendingNavigatePath: path }),
}));

export type { FileState };

/**
 * Put the listing of `path`, read at `readAt`, on screen. A filter belongs to the folder it
 * was typed in, so moving to another folder clears it; re-reading the same folder (after a
 * rename or a delete) keeps it, as the user is still using it. A `background` refresh keeps
 * what is checked, where it is still listed: it runs on its own (a job finished) and may land
 * while a context menu acts on those entries. Anything else starts with nothing checked.
 */
function showListing(path: string, entries: FileEntry[], readAt: number, background: boolean, navigation = false): void {
  const state = useFileStore.getState();
  const samePath = state.currentPath === path;
  const listed = new Set(entries.map(e => e.path));
  const selectedPaths = background
    ? new Set([...state.selectedPaths].filter(p => listed.has(p)))
    : new Set<string>();
  useFileStore.setState({
    entries, currentPath: path,
    selectedPaths,
    ...(samePath ? {} : { filterQuery: "", selectionAnchor: null }),
    // A folder the user moved to: an error left from an earlier move is no longer about where
    // they are. A refresh leaves it (the user may not have read it yet); a re-read of a cached
    // folder that fails afterwards sets its own.
    ...(navigation ? { navError: "" } : {}),
  });
  displayed = { path, startedAt: readAt };
}

/** Open `path`, keeping it in the history and as the last path once it is shown. */
async function openFolder(path: string, opts?: { validate?: boolean }): Promise<ListingResult> {
  // Not trimmed: a folder's own path (a breadcrumb, the history, a bookmark) is exact, and a
  // name may end in a space. The address bar trims what was typed, before it gets here.
  const trimmed = normalizePath(path);
  const { loadDirContent, updateLastPath } = useFileStore.getState();
  const outcome = await loadDirContent(trimmed, { navigation: true, validate: opts?.validate });
  // Overtaken, it is not where the user is: kept out of the history and the last path.
  if (outcome !== "shown") return outcome;
  useFileStore.setState((state) => {
    const { stack, idx } = state.navHistory;
    if (stack[idx] === trimmed) return state;
    const newStack = [...stack.slice(0, idx + 1), trimmed];
    return { navHistory: { stack: newStack, idx: newStack.length - 1 } };
  });
  updateLastPath(trimmed);
  return outcome;
}

/**
 * Take moved `paths` out of a clipboard holding them as cut: pasting them again would name
 * entries that are no longer there. A clipboard left with nothing is emptied.
 */
function dropFromCutClipboard(paths: readonly string[]): void {
  const { clipboard } = useFileStore.getState();
  if (clipboard?.op !== "cut") return;
  const moved = new Set(paths);
  const left = clipboard.paths.filter(p => !moved.has(p));
  if (left.length !== clipboard.paths.length) {
    useFileStore.setState({ clipboard: left.length ? { ...clipboard, paths: left } : null });
  }
}

/** What a copy or move stream has said: whether it reported success, its errors, and its last word. */
export interface TransferHeard {
  ok: boolean;
  errors: string[];
  /** The `end` event came: the operation is over (servers before it close the stream instead). */
  end: boolean;
}

/** What the progress dialog says when a copy or move stream ended without saying how it went. */
function lostTransfer(op: "copy" | "move"): string {
  return `The connection was lost before the ${op} said it had finished: the result is unknown. The folders are being read again; check them once they show.`;
}

/**
 * How a copy or move ended, from what its stream said. `ok` with no errors is a success, even
 * if the stream broke after it. Errors are failures, with the server's own messages, and a
 * note when the stream did not say it was over. Nothing said at all, the outcome is unknown.
 *
 * @param broken - The stream broke while being read (rather than closing or ending).
 * @param reason - Why it broke, when it did.
 */
export function transferOutcome(op: "copy" | "move", heard: TransferHeard, broken: boolean, reason?: string): { ok: boolean; error: string } {
  if (heard.ok && heard.errors.length === 0) return { ok: true, error: "" };
  const lost = `${lostTransfer(op)}${broken && reason ? ` (${reason})` : ""}`;
  if (heard.errors.length > 0) {
    return { ok: false, error: heard.end ? heard.errors.join("\n") : `${heard.errors.join("\n")}\n${lost}` };
  }
  if (heard.end) return { ok: false, error: `The ${op} ended without saying it went through. The folders are being read again; check them once they show.` };
  return { ok: false, error: lost };
}

/** The statuses /rename and /rename-batch refuse with before renaming anything (a batch: without a report). */
const PREFLIGHT_REFUSALS = new Set([400, 403, 404, 409]);

/** What a wrap dismissed while its folder was being made reports: the folder is there, empty. */
export function wrapCancelledMessage(name: string): string {
  return `"${name}" was made; nothing was moved into it.`;
}

/**
 * A new folder whose answer did not say whether it was made (lost, or from a proxy in front):
 * nothing is moved into it, and `folder` is read again so a folder that was made shows (and a
 * retry is not refused for a reason the user cannot see).
 */
async function uncertainFolder(folder: string, name: string): Promise<string> {
  await refreshAfterChange([folder], []);
  return `No answer came from the server: whether "${name}" was made is not known, and nothing was moved. The folder has been read again.`;
}

/** A single rename whose answer did not say what happened (lost, or from a proxy in front). */
function uncertainRename(name: string): string {
  return `No answer came from the server: whether "${name}" was renamed is not known. The folder has been read again.`;
}

/** A batch rename whose answer never came: what it did is not known. */
function unknownOutcome(): BatchRenameFailure {
  return {
    error: "No answer came from the server: whether the entries were renamed is not known. The folder has been read again.",
    results: [], rolledBack: false, unknown: true,
  };
}

/** The `error` a refusal carries, or `fallback` when it has none of ours (a proxy's page, say). */
function answerError(value: unknown, fallback: string): string {
  return (value as { error?: string } | null)?.error ?? fallback;
}

/**
 * After a change made here (a rename, say): re-read the folders it touched that are on screen.
 * `movedFolders` are folders that moved or went: listings of anything inside them are out of
 * date wherever they are held.
 */
async function refreshAfterChange(folders: string[], movedFolders: string[] = []): Promise<void> {
  for (const folder of movedFolders) listingCache.invalidateTree(folder);
  for (const folder of folders) listingCache.invalidate(folder);
  const { currentPath, loadDirContent } = useFileStore.getState();
  if (folders.some(f => normalizePath(f) === currentPath)) await loadDirContent(currentPath);
}

/** Ask the browser to confirm before a reload or close drops saves not yet answered. */
if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", (event) => {
    if (pendingChanges.length > 0) event.preventDefault();
  });
}

/** Show `change` at once, save it after the saves ahead of it, and give why it failed. */
function commitConfigChange(change: ConfigChange): Promise<string | null> {
  if (pendingChanges.length === 0) confirmedConfig = useFileStore.getState().fileBrowserConfig;
  pendingChanges.push(change);
  useFileStore.setState({ fileBrowserConfig: withChanges(confirmedConfig, pendingChanges) });
  return inTurn(() => sendConfigChange(change));
}

/** Save the oldest pending change. Never rejects, so the queue behind it always runs. */
async function sendConfigChange(change: ConfigChange): Promise<string | null> {
  let failure: string | null = null;
  const failed = (detail?: string): string =>
    detail ? `Failed to save file browser settings: ${detail}` : "Failed to save file browser settings";
  try {
    // A refusal (a path outside the allowed root, say) comes back as `error`, not a throw.
    const { data, error } = await change.send();
    if (error) {
      failure = failed((error.value as { error?: string } | null)?.error);
    } else {
      const stored = (data as { bookmarks?: Bookmark[] } | null)?.bookmarks;
      confirmedConfig = { ...change.apply(confirmedConfig), ...(stored ? { bookmarks: stored } : {}) };
    }
  } catch {
    failure = failed();
  }
  pendingChanges.shift();
  useFileStore.setState({ fileBrowserConfig: withChanges(confirmedConfig, pendingChanges) });
  if (failure !== null) {
    useToastStore.getState().push(failure, "error");
    // The server may have written part of it, or all of it with the answer lost: what is
    // stored is read again, after the saves still waiting.
    void useFileStore.getState().loadFileBrowserConfig().then((read) => {
      if (read) return;
      useToastStore.getState().push(
        "The file browser settings could not be read back: what is shown may differ from what is saved. Reload the page to check.", "error");
    });
  }
  return failure;
}
