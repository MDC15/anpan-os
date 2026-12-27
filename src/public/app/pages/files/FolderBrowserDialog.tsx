import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, FolderPlus, FolderUp, PanelLeft, RefreshCw, Search, X } from "lucide-react";
import { Dialog } from "../../components/Dialog";
import { api } from "../../lib/api";
import { useFileStore, visibleEntries } from "../../stores/fileStore";
import { entryNameProblem } from "../../../../lib/entry-names";
import { AddressBar } from "./AddressBar";
import { BookmarksPanel } from "./BookmarksPanel";
import { DrivesPanel } from "./DrivesPanel";
import { FileIcon } from "./FileIcon";
import { joinName } from "./batch-rename";
import { isWithinRoot } from "./breadcrumbs";
import { normalizePath, parentPath } from "./helpers";
import { useFolderBrowser } from "./useFolderBrowser";
import type { FileEntry } from "./types";

export interface FolderBrowserDialogProps {
  title:        string;
  /** The folder to start in. If it cannot be opened, it stays the choice until another folder opens. */
  initialPath:  string;
  /** "dir": only folders can be chosen, files are shown dimmed; "any": files can be chosen too. */
  mode?:        "dir" | "any";
  /**
   * What the action does, for its label: "Copy" reads "Copy here", or "Copy into …" with a
   * subfolder picked. Without it the action reads "Select".
   */
  verb?:        string;
  /**
   * Allow the action only for a folder that has been listed: not while the first listing is
   * on its way, and not after it failed. For a choice acted on at once (extract, copy, move);
   * a host path for a volume may well not exist yet, so that picker leaves it off.
   */
  requireListed?: boolean;
  /** Why `path` cannot be chosen (shown, with the action off), or null when it can. */
  problem?:     (path: string) => string | null;
  onChoose:     (path: string) => void;
  onClose:      () => void;
}

const ICON_BUTTON = "p-1.5 pointer-coarse:p-2.5 rounded-lg text-gray-400 hover:text-white hover:bg-gray-800 transition-colors disabled:opacity-30 disabled:cursor-not-allowed shrink-0";

/**
 * A folder browser in a dialog, working like the Files page: back, forward and up, the same
 * address bar (breadcrumbs; Ctrl+L or the pencil to type a path), a filter, bookmarks and
 * drives to the side, and a new folder. Folders are picked with a click (opened with a
 * double-click, Enter, or a tap on a touch screen); files are shown for context, dimmed,
 * unless `mode` is "any". The footer names the choice: the picked folder, else the one shown.
 *
 * Its navigation is its own (the page behind does not move), and it shares the page's
 * listing cache, so folders seen in either open at once.
 */
export function FolderBrowserDialog({ title, initialPath, mode = "dir", verb, requireListed = false, problem, onChoose, onClose }: FolderBrowserDialogProps) {
  const browser = useFolderBrowser(initialPath);
  const filesRoot = useFileStore(s => s.filesRoot);
  const homeLoaded = useFileStore(s => s.homeLoaded);
  const configLoaded = useFileStore(s => s.configLoaded);
  const showHidden = useFileStore(s => s.showHidden);

  // The files root comes with the home folder; a picker opened from another page may be first.
  useEffect(() => { if (!homeLoaded) void useFileStore.getState().loadHomePath().catch(() => {}); }, [homeLoaded]);
  // So are the bookmarks, with the Files settings: read here too (without opening any folder
  // in Files) when the picker opens before Files has been visited.
  useEffect(() => { if (!configLoaded) void useFileStore.getState().loadFileBrowserConfig(); }, [configLoaded]);

  const [filter, setFilter] = useState("");
  /** The entry picked in the listing, if any: the choice instead of the folder shown. */
  const [picked, setPicked] = useState<string | null>(null);
  /**
   * A folder just made, to pick once the listing has it: picked by its name there, so by the
   * path the server lists it under (absolute, links resolved) rather than one built here.
   */
  const [pickName, setPickName] = useState<string | null>(null);
  useEffect(() => {
    if (pickName === null) return;
    const made = browser.entries.find(e => e.name === pickName);
    if (made) { setPicked(made.path); setPickName(null); }
  }, [browser.entries, pickName]);
  const [placesOpen, setPlacesOpen] = useState(() => typeof window !== "undefined" && window.matchMedia("(min-width: 768px)").matches);
  const [creating, setCreating] = useState(false);
  const scopeRef = useRef<HTMLDivElement>(null);
  const listboxRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  // A pick and a filter belong to the folder they were made in.
  useEffect(() => { setPicked(null); setPickName(null); setFilter(""); setCreating(false); }, [browser.path]);

  const shown = useMemo(() => visibleEntries(browser.entries, showHidden, filter), [browser.entries, showHidden, filter]);
  const choosable = (e: FileEntry) => e.isDir || mode === "any";

  const pickedEntry = picked ? browser.entries.find(e => e.path === picked) ?? null : null;
  const choice = pickedEntry?.path ?? browser.path;
  const choiceProblem = problem?.(choice) ?? null;
  // A picked entry was listed, so it exists; the folder shown must have been, when asked.
  const notListed = requireListed && !pickedEntry && (!browser.listed || browser.loading);
  const canChoose = !choiceProblem && !notListed && (mode === "any" || !pickedEntry || pickedEntry.isDir);
  const label = !verb ? "Select" : pickedEntry ? `${verb} into “${pickedEntry.name}”` : `${verb} here`;

  const choose = (path: string) => { onChoose(path); onClose(); };
  // Also from a starting path that could not be opened (a volume folder not made yet): its
  // parent may well exist. Not from a relative one, which has no parent to name.
  const canGoUp = browser.path.startsWith("/") && normalizePath(browser.path) !== "/" && isWithinRoot(parentPath(browser.path), filesRoot);

  /** Open an entry: a folder is entered, a file (in "any" mode) chosen. */
  const activate = (entry: FileEntry) => {
    if (entry.isDir) void browser.navigate(entry.path);
    else if (mode === "any" && !problem?.(entry.path)) choose(entry.path);
  };

  // ── Keyboard: one tab stop for the listing, arrows move the pick (as a listbox does) ──
  const onListKey = (e: React.KeyboardEvent) => {
    const items = shown.filter(choosable);
    const at = items.findIndex(i => i.path === picked);
    const move = (i: number) => {
      const item = items[Math.max(0, Math.min(items.length - 1, i))];
      if (!item) return;
      setPicked(item.path);
      document.getElementById(optionId(listId, item.path))?.scrollIntoView({ block: "nearest" });
    };
    if (e.altKey && e.key === "ArrowUp") { e.preventDefault(); if (canGoUp) browser.up(); return; }
    if (e.altKey && e.key === "ArrowLeft") { e.preventDefault(); browser.back(); return; }
    if (e.altKey && e.key === "ArrowRight") { e.preventDefault(); browser.forward(); return; }
    switch (e.key) {
      case "ArrowDown": e.preventDefault(); move(at + 1); break;
      case "ArrowUp":   e.preventDefault(); move(at < 0 ? items.length - 1 : at - 1); break;
      case "Home":      e.preventDefault(); move(0); break;
      case "End":       e.preventDefault(); move(items.length - 1); break;
      case "Enter": {
        const entry = items[at];
        if (entry) { e.preventDefault(); activate(entry); }
        break;
      }
      case "Backspace": if (canGoUp) { e.preventDefault(); browser.up(); } break;
      // Back to choosing the folder shown; with nothing picked, Escape closes the dialog.
      case "Escape": if (picked) { e.preventDefault(); e.stopPropagation(); setPicked(null); } break;
    }
  };

  const openFromBar = async (path: string) => {
    if (!path.startsWith("/")) return false;
    return browser.navigate(path);
  };

  return (
    <Dialog
      open
      title={title}
      onClose={onClose}
      disableBackdropClose
      size="xl"
      height="fill"
      fullScreenOnPhone
      footer={
        <>
          <div className="mr-auto min-w-0 flex-1 self-center text-xs">
            <p className="text-gray-500 truncate" title={choice}>
              <span className="sr-only">Chosen: </span>
              <span className="font-mono text-gray-200">{choice}</span>
            </p>
            <p aria-live="polite" className="text-amber-400/90 truncate min-h-4">
              {choiceProblem ?? (notListed && !browser.loading ? "This folder could not be opened" : "")}
            </p>
          </div>
          <button type="button" onClick={onClose} className="px-4 py-2 text-sm text-gray-400 hover:text-white transition-colors shrink-0 min-h-11 sm:min-h-0">
            Cancel
          </button>
          <button type="button" onClick={() => choose(choice)} disabled={!canChoose}
            className="px-4 py-2 text-sm bg-amber-500 hover:bg-amber-400 text-black font-semibold rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed shrink-0 max-w-56 truncate min-h-11 sm:min-h-0">
            {label}
          </button>
        </>
      }
    >
      <div ref={scopeRef} className="flex flex-col gap-2 flex-1 min-h-0">
        {/* Toolbar: as on the Files page. */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button type="button" onClick={() => setPlacesOpen(o => !o)} aria-expanded={placesOpen} aria-controls={`${listId}-places`}
            title={placesOpen ? "Hide bookmarks and drives" : "Show bookmarks and drives"} aria-label="Bookmarks and drives"
            className={`${ICON_BUTTON} ${placesOpen ? "text-white bg-gray-700" : ""}`}>
            <PanelLeft size={16} aria-hidden="true" />
          </button>
          <button type="button" onClick={browser.back} disabled={!browser.canBack} title="Back (Alt+Left)" aria-label="Back" className={ICON_BUTTON}>
            <ChevronLeft size={16} aria-hidden="true" />
          </button>
          <button type="button" onClick={browser.forward} disabled={!browser.canForward} title="Forward (Alt+Right)" aria-label="Forward" className={ICON_BUTTON}>
            <ChevronRight size={16} aria-hidden="true" />
          </button>
          <button type="button" onClick={browser.up} disabled={!canGoUp} title="Up (Alt+Up)" aria-label="Up one folder" className={ICON_BUTTON}>
            <FolderUp size={16} aria-hidden="true" />
          </button>
          <button type="button" onClick={() => void browser.refresh()} title="Refresh" aria-label="Refresh" className={ICON_BUTTON}>
            <RefreshCw size={16} aria-hidden="true" />
          </button>
          <AddressBar
            currentPath={browser.path}
            root={filesRoot}
            onNavigate={openFromBar}
            navError={browser.error}
            readNavError={browser.readError}
            shortcutBlocked={false}
            scope={scopeRef}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-40">
            <Search size={13} aria-hidden="true" className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-500 pointer-events-none" />
            <input
              type="text"
              value={filter}
              onChange={(e) => { setFilter(e.target.value); setPicked(null); }}
              onKeyDown={(e) => {
                if (e.key === "Escape" && filter) { e.preventDefault(); e.stopPropagation(); setFilter(""); }
                if (e.key === "ArrowDown") { e.preventDefault(); listboxRef.current?.focus(); }
              }}
              placeholder="Find in this folder…"
              aria-label="Find in this folder"
              className="w-full pl-8 pr-7 py-1.5 pointer-coarse:py-2.5 rounded-lg bg-gray-800 border border-gray-700 text-xs text-gray-200 placeholder:text-gray-600 focus:outline-none focus:border-violet-500/60 transition-colors"
            />
            {filter && (
              <button type="button" onClick={() => setFilter("")} aria-label="Clear the filter" title="Clear (Esc)"
                className="absolute right-1 top-1/2 -translate-y-1/2 p-1 pointer-coarse:p-2.5 text-gray-500 hover:text-gray-200">
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>
          <button type="button" onClick={() => setCreating(true)} disabled={!browser.listed || creating}
            className="flex items-center gap-1.5 px-3 py-1.5 pointer-coarse:py-2.5 rounded-lg text-xs font-medium bg-gray-800 hover:bg-gray-700 text-gray-300 hover:text-white transition-colors disabled:opacity-40 shrink-0">
            <FolderPlus size={13} aria-hidden="true" /> New folder
          </button>
        </div>

        {browser.error && (
          <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg bg-red-500/10 border border-red-500/20 px-3 py-2 text-xs text-red-300">
            <span className="flex-1 min-w-0 break-words">{browser.error}</span>
            {/* A picker for paths that may not exist yet (a volume's host folder) can take it anyway. */}
            {!requireListed && browser.failedPath && !problem?.(browser.failedPath) && (
              <button type="button" onClick={() => choose(browser.failedPath!)}
                className="px-2 py-1 pointer-coarse:min-h-11 rounded bg-gray-800 hover:bg-gray-700 text-gray-200 shrink-0">
                Use this path anyway
              </button>
            )}
            <button type="button" onClick={browser.dismissError} aria-label="Dismiss the error" title="Dismiss"
              className="p-1 pointer-coarse:p-2.5 rounded text-gray-400 hover:text-white shrink-0">
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        )}

        <div className="flex gap-3 flex-1 min-h-0">
          {placesOpen && (
            // Beside the listing from md up; on a phone it takes the listing's place until hidden.
            <aside id={`${listId}-places`} aria-label="Bookmarks and drives"
              className="w-full md:w-60 shrink-0 overflow-y-auto space-y-3 max-md:flex-1">
              <BookmarksPanel currentPath={browser.path} editable={false}
                onOpen={(p) => { void browser.navigate(p); if (!window.matchMedia("(min-width: 768px)").matches) setPlacesOpen(false); }} />
              <DrivesPanel currentPath={browser.path}
                onOpen={(p) => { void browser.navigate(p); if (!window.matchMedia("(min-width: 768px)").matches) setPlacesOpen(false); }} />
            </aside>
          )}

          <div className={`flex-1 min-w-0 min-h-0 flex flex-col rounded-lg border border-gray-800 overflow-hidden ${placesOpen ? "max-md:hidden" : ""}`}>
            {creating && (
              <NewFolderForm
                folder={browser.path}
                names={browser.entries.map(e => e.name)}
                onDone={async (made) => {
                  setCreating(false);
                  if (!made) { listboxRef.current?.focus(); return; }
                  setPickName(made);
                  await browser.refresh();
                  listboxRef.current?.focus();
                }}
                onMadeAfterCancel={() => void browser.refresh()}
              />
            )}
            {browser.loading && browser.entries.length === 0 ? (
              <p className="p-4 text-sm text-gray-500">Loading…</p>
            ) : (
              <div
                ref={listboxRef}
                role="listbox"
                tabIndex={0}
                aria-label={`Contents of ${browser.path}`}
                aria-activedescendant={picked ? optionId(listId, picked) : undefined}
                onKeyDown={onListKey}
                // A click on the empty part of the list goes back to choosing the folder shown.
                onClick={(e) => { if (e.target === e.currentTarget) setPicked(null); }}
                className="flex-1 min-h-0 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500/60"
              >
                {shown.length === 0 && (
                  <p className="p-4 text-center text-xs text-gray-600">
                    {filter ? "Nothing here matches." : browser.listed ? "Empty folder" : ""}
                  </p>
                )}
                {shown.map((entry, i) => (
                  <BrowserRow
                    key={entry.path}
                    id={optionId(listId, entry.path)}
                    entry={entry}
                    choosable={choosable(entry)}
                    picked={picked === entry.path}
                    deferred={i >= 60}
                    onPick={() => setPicked(entry.path)}
                    onOpen={() => activate(entry)}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </Dialog>
  );
}

/** The DOM id of the option for `path` in the listbox `listId`. */
function optionId(listId: string, path: string): string {
  return `${listId}-o-${encodeURIComponent(path)}`;
}

/**
 * One entry of the listing, an option of the listbox. A click picks it, a double-click opens
 * it; on a touch screen, where a double tap is no gesture, a tap on a folder opens it (the
 * folder shown is then the choice). A file that cannot be chosen is dimmed and inert.
 */
function BrowserRow({ id, entry, choosable, picked, deferred, onPick, onOpen }: {
  id: string; entry: FileEntry; choosable: boolean; picked: boolean; deferred: boolean;
  onPick: () => void; onOpen: () => void;
}) {
  return (
    <div
      id={id}
      role="option"
      aria-selected={picked}
      aria-disabled={choosable ? undefined : true}
      onClick={(e) => {
        if (!choosable) return;
        const touch = (e.nativeEvent as PointerEvent).pointerType === "touch";
        if (touch && entry.isDir) onOpen();
        else onPick();
      }}
      onDoubleClick={() => { if (choosable) onOpen(); }}
      className={`flex items-center gap-2 px-3 py-1.5 pointer-coarse:py-3 text-sm border-b border-gray-900 select-none ${
        !choosable ? "opacity-40 cursor-default" : picked ? "bg-blue-950 text-white cursor-pointer" : "hover:bg-gray-900 cursor-pointer"
      } ${deferred ? "[content-visibility:auto] [contain-intrinsic-size:auto_none_auto_33px]" : ""}`}
    >
      <FileIcon entry={entry} />
      <span className="min-w-0 flex-1 truncate text-gray-200" title={entry.name}>{entry.name}</span>
      {entry.isDir && <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-gray-600" />}
    </div>
  );
}

/**
 * Make a folder in `folder`: its name checked as it is typed (valid, and not taken), then
 * made on the server. `onDone` gets the new folder's name, or null when cancelled. Cancelled
 * (or gone) while the folder was being made, the form picks nothing when it is made: the
 * user has moved on. `onMadeAfterCancel` then only lets the listing catch up.
 */
function NewFolderForm({ folder, names, onDone, onMadeAfterCancel }: {
  folder: string; names: string[]; onDone: (made: string | null) => void; onMadeAfterCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const problem = name === "" ? null : entryNameProblem(name) ?? (names.includes(name) ? "An entry with this name already exists" : null);
  const hintId = useId();
  /** Whether the form is still in use: false once cancelled or unmounted. */
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const cancel = () => { active.current = false; onDone(null); };

  const create = async () => {
    if (name === "" || problem || busy) return;
    setBusy(true);
    setFailure(null);
    const path = joinName(folder, name);
    try {
      const { error } = await api.api.files.mkdir.post({ path });
      if (error) { setFailure((error.value as { error?: string } | null)?.error ?? "The folder could not be made"); return; }
    } catch {
      setFailure("Connection lost");
      return;
    } finally {
      setBusy(false);
    }
    // The Files page may be showing this folder: it is read again there too.
    await useFileStore.getState().refreshFolders([folder]);
    if (active.current) onDone(name);
    else onMadeAfterCancel();
  };

  return (
    <form onSubmit={(e) => { e.preventDefault(); void create(); }} className="flex flex-wrap items-center gap-2 p-2 border-b border-gray-800 bg-gray-900/60">
      <input
        autoFocus
        value={name}
        onChange={(e) => { setName(e.target.value); setFailure(null); }}
        onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancel(); } }}
        placeholder="New folder name"
        aria-label="New folder name"
        aria-invalid={problem || failure ? true : undefined}
        aria-describedby={hintId}
        spellCheck={false}
        autoComplete="off"
        className="flex-1 min-w-40 bg-gray-800 border border-gray-700 rounded-lg px-3 py-1.5 text-sm text-white outline-none focus:border-blue-500 aria-invalid:border-red-500/70"
      />
      <button type="submit" disabled={name === "" || !!problem || busy}
        className="px-3 py-1.5 pointer-coarse:min-h-11 rounded-lg text-xs font-medium bg-gray-700 hover:bg-gray-600 text-white disabled:opacity-40">
        {busy ? "Making…" : "Make folder"}
      </button>
      <button type="button" onClick={cancel} className="px-2 py-1.5 pointer-coarse:min-h-11 text-xs text-gray-400 hover:text-white">
        Cancel
      </button>
      <p id={hintId} aria-live="polite" className="basis-full text-xs text-red-400 empty:hidden">{failure ?? problem ?? ""}</p>
    </form>
  );
}
