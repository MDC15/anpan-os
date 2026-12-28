import { useRef, useEffect, useState, useMemo } from "react";
import { bookmarkLabel, homeFolder, useFileStore, visibleEntries }  from "../stores/fileStore";
import { useStacksStore } from "../stores/stacksStore";
import { useSystemStore } from "../stores/systemStore";
import { useToastStore }  from "../stores/toastStore";
import { TopBar }        from "./home/TopBar";
import { ChevronLeft, ChevronRight, FolderUp, House, LayoutGrid, List,
         FolderOpen, FolderInput, Pencil, Download, Archive, PackageOpen, ShieldCheck, Info,
         Trash2, FolderPlus, Upload, Share2, FolderMinus,
         Copy, Scissors, ClipboardPaste, PanelLeft, FolderSearch, RefreshCw,
         Bookmark, X, Settings2, Check, Eye, EyeOff, AudioLines, Search, Tags,
         FolderOutput, Link, Music, ListStart, ListEnd, ListPlus } from "lucide-react";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Dialog }        from "../components/Dialog";
import { SidePanel, useSidePanel } from "../components/SidePanel";
import type { FileEntry } from "./files/types";
import { clickIntent, contextTargets, copyPathText, formatSize, itemCount, parentPath, selectionWithContextEntry, summarizeNames, transferProblem, type CopyPathKind } from "./files/helpers";
import { AddressBar }    from "./files/AddressBar";
import { isWithinRoot }  from "./files/breadcrumbs";
import { JobView }       from "../components/JobView";
import { PathPickerDialog } from "../components/PathPickerDialog";
import { ContextMenu, CtxIconButton, CtxIconRow, CtxItem, CtxSep, CtxSubmenu } from "./files/ContextMenu";
import { FolderBrowserDialog } from "./files/FolderBrowserDialog";
import { copyText } from "../lib/clipboard";
import { FilePreview }   from "./files/FilePreview";
import { ChmodDialog }   from "./files/ChmodDialog";
import { ListingTable }  from "./files/ListingTable";
import { GridView }      from "./files/GridView";
import { SambaManagerDialog } from "./files/SambaManagerDialog";
import { AddShareDialog }     from "./files/AddShareDialog";
import { UploadProgressDialog } from "./files/UploadProgressDialog";
import { OperationProgressDialog } from "./files/OperationProgressDialog";
import { FileInfoPanel }  from "./files/FileInfoPanel";
import { FileBrowserConfigDialog } from "./files/FileBrowserConfigDialog";
import { musicKind, runMusicAction } from "./files/music-actions";
import { entryMenu, iconRow, pasteDestination, type ItemId, type MenuGroup, type MenuInput } from "./files/context-menu-model";
import { Id3EditorDialog } from "./files/Id3EditorDialog";
import { RenameDialogs }   from "./files/RenameDialogs";
import { WrapFolderDialogs } from "./files/WrapFolderDialog";
import { isTextEntry, overlayOpen } from "../lib/keyboard";

/**
 * Render the main file manager UI including navigation controls, the left side panel (bookmarks, drives, Samba, info), the file listing (list/grid), and all related dialogs and context menus.
 *
 * @param onNavigate - Callback invoked when a top-bar navigation action requests navigating to a different app route; receives the target path.
 * @returns The Files page React element.
 */

/** The icon row's icons. */
const ROW_ICONS: Record<"cut" | "copy" | "paste" | "rename" | "delete", React.ReactNode> = {
  cut: <Scissors size={16} />, copy: <Copy size={16} />, paste: <ClipboardPaste size={16} />,
  rename: <Pencil size={16} />, delete: <Trash2 size={16} />,
};

/** The submenus' icons. */
const GROUP_ICONS: Record<MenuGroup["id"], React.ReactNode> = {
  organize: <FolderInput size={14} />, "copy-path": <Link size={14} />, archive: <Archive size={14} />,
  music: <Music size={14} />, convert: <AudioLines size={14} />,
};

/** Each list item's icon; items of a submenu have none of their own. */
const ITEM_ICONS: Partial<Record<ItemId, React.ReactNode>> = {
  open: <FolderOpen size={14} />, download: <Download size={14} />, "paste-here": <ClipboardPaste size={14} />,
  "copy-to": <FolderInput size={14} />, "move-to": <FolderOutput size={14} />, wrap: <FolderPlus size={14} />,
  compress: <Archive size={14} />, "extract-here": <PackageOpen size={14} />, "extract-to": <FolderInput size={14} />,
  "music-open": <Music size={14} />, "music-next": <ListStart size={14} />, "music-queue": <ListEnd size={14} />,
  "music-playlist": <ListPlus size={14} />, "music-folder": <Music size={14} />, "music-m3u": <Music size={14} />,
  "convert-mp3": <AudioLines size={14} />, "edit-id3": <Tags size={14} />, "convert-folder": <AudioLines size={14} />,
  share: <Share2 size={14} />, "remove-share": <FolderMinus size={14} />,
  permissions: <ShieldCheck size={14} />, info: <Info size={14} />,
};

export function FilesPage({ onNavigate }: { onNavigate: (path: string) => void }) {
  const {
    // Nav
    currentPath, entries, loadingDir, navError, navHistory, homePath, filesRoot,
    navigateTo, goHome, loadDirContent, goBack, goForward, setNavError,
    // Preview
    drawerEntry, fileContent, fileBinary, saving, saveMsg,
    setDrawerEntry, setFileContent, openFile, saveFile,
    // Rename
    setRenameTargets, setWrapTargets,
    // Delete
    deleteTargets, setDeleteTargets, confirmDelete,
    // New folder
    creatingFolder, newFolderName, setCreatingFolder, setNewFolderName, commitNewFolder,
    // View / selection
    viewMode, setViewMode, selectedPaths, toggleSelect, toggleSelectAll,
    showHidden, toggleShowHidden,
    filterQuery, setFilterQuery,
    // Convert
    convertFlac, convertFlacFolder,
    // Context menu
    ctxMenu, setCtxMenu,
    // Upload
    handleUpload,
    // ChMod
    chmodTarget, setChmodTarget,
    // Info
    infoTarget, setInfoTarget,
    // Archive
    archiveJob, setArchiveJob, compress, extract,
    // Clipboard
    clipboard, setClipboard, pasteClipboard, transfer, calculateFolderSize, folderSizes,
    // Samba
    shares, sambaSetupPresent, removeShare,
    // Config / bookmarks
    fileBrowserConfig, configLoaded, addBookmark, removeBookmark,
  } = useFileStore();

  const version = useStacksStore(s => s.version);
  const { isRoot, hasBin } = useSystemStore();
  const sambaEnabled = isRoot && hasBin("smbd");

  const [sambaManagerOpen, setSambaManagerOpen] = useState(false);
  const [pendingRemoveShare, setPendingRemoveShare] = useState<(typeof shares)[number] | null>(null);
  const [addShareInitial, setAddShareInitial] = useState<{ name: string; path: string } | null>(null);

  // The key predates the panel's move to the left; kept, so a collapsed panel stays collapsed.
  const info = useSidePanel("files-panel-open");
  const panelOpen = info.open;

  const [configOpen,          setConfigOpen]          = useState(false);
  const [showBookmarkPopover, setShowBookmarkPopover] = useState(false);
  const [bookmarkName,        setBookmarkName]        = useState("");

  const isBookmarked = fileBrowserConfig.bookmarks.some(b => b.path === currentPath);

  /** Where Home goes: the configured start path, else the user's home folder. */
  const homeTarget = homeFolder(fileBrowserConfig.startPath, homePath);

  const togglePanel = info.toggle;
  /**
   * Open the Samba manager from the side panel. On a phone the panel is a modal drawer, in
   * front of any dialog and leaving it inert: the drawer is closed first, and the dialog
   * opened once it has gone, when focus is back on the panel's toggle.
   */
  const openSambaManager = () => {
    const drawer = document.getElementById("files-side");
    if (drawer instanceof HTMLDialogElement && drawer.open) {
      drawer.addEventListener("close", () => setSambaManagerOpen(true), { once: true });
      info.setOpen(false);
    } else {
      setSambaManagerOpen(true);
    }
  };
  // On a phone the side drawer covers the page and makes it inert: it steps aside for a new
  // folder, which is what picking a bookmark or a drive there is for, and for an error to
  // read and dismiss.
  const closeInfoDrawer = info.wide ? null : info.setOpen;
  useEffect(() => { closeInfoDrawer?.(false); }, [currentPath, closeInfoDrawer]);
  // A menu opened in another folder must not act there: it closes when the folder changes.
  useEffect(() => { setCtxMenu(null); }, [currentPath, setCtxMenu]);
  useEffect(() => { if (navError) closeInfoDrawer?.(false); }, [navError, closeInfoDrawer]);

  useEffect(() => {
    const store = useFileStore.getState();
    const pending = store.pendingNavigatePath;
    if (pending) store.setPendingPath(null);
    store.initialize(pending ?? undefined);
    useStacksStore.getState().initialize();
  }, []);

  const fileInputRef       = useRef<HTMLInputElement>(null);
  const bookmarkPopoverRef = useRef<HTMLDivElement>(null);
  const listingRef         = useRef<HTMLElement>(null);

  // The listing scrolls on its own now, not with the window: a new folder starts at its top
  // instead of at the scroll position the previous one was left at.
  useEffect(() => { listingRef.current?.scrollTo({ top: 0 }); }, [currentPath]);

  /** Open a folder for the address bar; whether it opened, or its error is showing. */
  const openFromAddressBar = async (path: string): Promise<boolean> => {
    if (!path.startsWith("/")) { useFileStore.getState().refusePath(path); return false; }
    await navigateTo(path);
    return !useFileStore.getState().navError;
  };

  useEffect(() => {
    if (!showBookmarkPopover) return;
    const handler = (e: MouseEvent) => {
      if (bookmarkPopoverRef.current && !bookmarkPopoverRef.current.contains(e.target as Node)) {
        setShowBookmarkPopover(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [showBookmarkPopover]);

  // F2 renames what is checked, as in Explorer: one entry in the rename dialog, several in the
  // batch rename. Not from a text field, nor while a dialog or menu has the keyboard.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "F2" || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.defaultPrevented) return;
      if (isTextEntry(e.target) || overlayOpen()) return;
      const { entries: all, selectedPaths: checked, showHidden: hidden, filterQuery: query } = useFileStore.getState();
      const targets = visibleEntries(all, hidden, query).filter(entry => checked.has(entry.path));
      if (targets.length === 0) return;
      e.preventDefault();
      setRenameTargets(targets);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setRenameTargets]);

  const canBack    = navHistory.idx > 0;
  const canForward = navHistory.idx < navHistory.stack.length - 1;
  // Up stops at the file manager's root: the server would refuse the folder above it.
  const canGoUp    = currentPath !== "/" && isWithinRoot(parentPath(currentPath), filesRoot);

  // ── Row helpers ───────────────────────────────────────────────────────────

  /** Open an entry: a folder is entered, a file previewed. */
  function openEntry(entry: FileEntry) {
    useFileStore.getState().clearSelection();
    if (entry.isDir) void navigateTo(entry.path);
    else void openFile(entry);
  }

  /**
   * A click on an entry, as in Explorer and Finder (see clickIntent): a plain click selects
   * it alone, Ctrl/Cmd toggles it, Shift selects the range from the anchor (Ctrl+Shift adds
   * it); a double-click or Enter opens it. A tap on a touch screen opens it, as a double tap
   * is no gesture there; the row's checkbox selects.
   */
  function handleRowClick(e: React.MouseEvent, entry: FileEntry) {
    const pointerType = (e.nativeEvent as PointerEvent).pointerType;
    const coarse = window.matchMedia("(pointer: coarse)").matches;
    const store = useFileStore.getState();
    switch (clickIntent({ ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, pointerType }, coarse)) {
      case "open":      openEntry(entry); break;
      case "select":    store.selectOnly(entry.path); break;
      case "toggle":    store.toggleSelect(entry.path); break;
      case "range":     store.selectRange(entry.path, false); break;
      case "range-add": store.selectRange(entry.path, true); break;
    }
  }

  /**
   * Open the context menu on `entry`: a checked entry keeps the selection, any other becomes
   * the only checked one (see selectionWithContextEntry). Opened from the keyboard (the menu key, or Shift+F10 on a
   * row's checkbox) the event has no pointer position, so the menu goes under the row.
   */
  function handleRowCtx(e: React.MouseEvent, entry: FileEntry) {
    e.preventDefault(); e.stopPropagation();
    const state = useFileStore.getState();
    const selected = selectionWithContextEntry(state.selectedPaths, entry.path);
    if (selected !== state.selectedPaths) useFileStore.setState({ selectedPaths: selected });
    let { clientX: x, clientY: y } = e;
    const keyboard = x === 0 && y === 0;
    if (keyboard) {
      const box = e.currentTarget.getBoundingClientRect();
      x = box.left + 24;
      y = box.bottom;
    }
    setCtxMenu({ x, y, entry, targets: contextTargets(state.entries, selected, entry), keyboard });
  }

  /**
   * What the menu's multi-entry actions (Copy, Cut, Compress, Delete) apply to: the entries
   * checked when it opened, the right-clicked one included. Single-entry actions use
   * `ctxMenu.entry`.
   */
  const ctxTargets: FileEntry[] = ctxMenu?.entry ? (ctxMenu.targets ?? [ctxMenu.entry]) : [];
  const ctxPaths = ctxTargets.map(e => e.path);
  /** " 4 items" after a multi-entry action's name when it applies to more than one. */

  /** What "Copy to…" or "Move to…" is choosing a destination for. */
  const [transferring, setTransferring] = useState<{ op: "copy" | "move"; entries: FileEntry[] } | null>(null);

  /** Copy the menu's entries' paths or names, one per line, and say whether it worked. */
  const copyPaths = (kind: CopyPathKind) => {
    const text = copyPathText(ctxTargets, kind);
    const what = kind === "path" ? (ctxTargets.length > 1 ? `${ctxTargets.length} paths` : "Path")
      : ctxTargets.length > 1 ? `${ctxTargets.length} names` : "Name";
    setCtxMenu(null);
    void copyText(text).then((copied) => {
      useToastStore.getState().push(copied ? `${what} copied` : "Could not copy to the clipboard", copied ? "success" : "error");
    });
  };

  /** What the entry menu is built from (see context-menu-model), when it is open on an entry. */
  const menuInput: MenuInput | null = ctxMenu?.entry ? {
    entry: ctxMenu.entry,
    targets: ctxTargets,
    currentPath,
    clipboard,
    music: musicKind(ctxMenu.entry, ctxTargets),
    sharing: sambaEnabled && !!sambaSetupPresent,
    shared: shares.some(sh => sh.source === "anpan" && sh.path === ctxMenu.entry!.path),
  } : null;

  /** A button of the icon row. */
  function runRowButton(id: "cut" | "copy" | "paste" | "rename" | "delete", input: MenuInput) {
    setCtxMenu(null);
    switch (id) {
      case "cut":    setClipboard("cut", ctxPaths); break;
      case "copy":   setClipboard("copy", ctxPaths); break;
      case "paste":  void pasteClipboard(pasteDestination(input)); break;
      case "rename": setRenameTargets(ctxTargets); break;
      case "delete": setDeleteTargets(ctxTargets); break;
    }
  }

  /** An item of the entry menu's list. */
  function runItem(id: ItemId) {
    const e = ctxMenu?.entry;
    if (!e) return;
    if (id === "copy-path-full" || id === "copy-path-name" || id === "copy-path-stem") {
      copyPaths(id === "copy-path-full" ? "path" : id === "copy-path-name" ? "name" : "stem");
      return;
    }
    setCtxMenu(null);
    switch (id) {
      case "open":           e.isDir ? void navigateTo(e.path) : void openFile(e); break;
      case "download":       window.open(`/api/files/download?path=${encodeURIComponent(e.path)}`); break;
      case "paste-here":     void pasteClipboard(currentPath); break;
      case "copy-to":        setTransferring({ op: "copy", entries: ctxTargets }); break;
      case "move-to":        setTransferring({ op: "move", entries: ctxTargets }); break;
      case "wrap":           setWrapTargets(ctxTargets); break;
      case "compress":       void compress(ctxPaths); break;
      case "extract-here":   void extract(e); break;
      case "extract-to":     setExtractToEntry(e); break;
      case "music-open": case "music-next": case "music-queue": case "music-playlist": case "music-folder": case "music-m3u":
        runMusicAction(id, e, ctxTargets); break;
      case "convert-mp3":    void convertFlac(e.path); break;
      case "edit-id3":       setId3Target(e); break;
      case "convert-folder": void convertFlacFolder(e.path); break;
      case "share":          setAddShareInitial({ name: e.name.toLowerCase().replace(/[^a-z0-9]/g, "-"), path: e.path }); break;
      case "remove-share": {
        const share = shares.find(sh => sh.path === e.path && sh.source === "anpan");
        if (share) setPendingRemoveShare(share);
        break;
      }
      case "permissions":    setChmodTarget(e); break;
      case "info":           setInfoTarget(e); break;
    }
  }

  /** The archive "Extract to…" is choosing a folder for. */
  const [extractToEntry, setExtractToEntry] = useState<FileEntry | null>(null);
  /** The MP3 whose tags are open in the ID3 editor. */
  const [id3Target, setId3Target] = useState<FileEntry | null>(null);

  // All shared paths (including external) — used for visual badge on FileIcon
  const allSharedPaths = new Set(shares.map(s => s.path));
  // Only anpan-managed paths — used to gate "Remove Share" vs "Share…" actions

  // Dotfiles are filtered here rather than server-side: the listing is already fetched,
  // and toggling stays instant instead of costing a round trip.
  const shownEntries = useMemo(
    () => visibleEntries(entries, showHidden, filterQuery),
    [entries, showHidden, filterQuery],
  );
  // Counted against what the dotfile toggle already allows, so the readout describes the
  // filter's own effect rather than blaming it for hidden files.
  const filterableCount = useMemo(
    () => visibleEntries(entries, showHidden).length,
    [entries, showHidden],
  );
  // Measured against filterableCount, not shownEntries: this number labels the dotfile
  // toggle, so counting entries the *filter* removed would offer to reveal files that
  // are not dotfiles and would stay hidden if the toggle were flipped.
  const hiddenCount = entries.length - filterableCount;

  const sharedRowProps = {
    entries: shownEntries, creatingFolder, newFolderName, selectedPaths,
    sharedPaths: allSharedPaths, clipboard,
    onRowClick: handleRowClick, onRowOpen: openEntry, onRowCtx: handleRowCtx,
    onFolderNameChange: setNewFolderName, onFolderCommit: commitNewFolder,
    onFolderCancel: () => setCreatingFolder(false),
    onToggleSelect: toggleSelect, onToggleSelectAll: toggleSelectAll,
  };

  // ── Render ────────────────────────────────────────────────────────────────

  return (
    // The page is exactly the window's height (less the Music Player's bar: h-app), so the side panel and the listing each scroll
    // on their own below the fixed top bar and toolbar (the Home page's layout). The one
    // place that sets the page's height.
    <div className="h-app bg-gray-950 text-white flex flex-col overflow-hidden">

      <TopBar
        version={version}
        onNavigate={onNavigate}
        currentPath="/files"
        showUpdates={false}
      />

      {/* Toolbar */}
      <div className="wp-bar px-3 sm:px-5 py-3 flex flex-wrap items-center gap-2 border-b border-gray-900">
        {/* First, above the panel it opens. */}
        <button onClick={togglePanel} title={panelOpen ? "Hide side panel" : "Show side panel"}
          aria-label="Side panel" aria-expanded={panelOpen} aria-controls="files-side"
          className={`p-1.5 rounded-lg transition-colors shrink-0 ${panelOpen && info.wide ? "text-white bg-gray-700" : "text-gray-400 hover:text-white hover:bg-gray-800"}`}>
          <PanelLeft size={16} />
        </button>
        <button onClick={goBack} disabled={!canBack || loadingDir} title="Back" aria-label="Back"
          className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-gray-800 transition-colors disabled:opacity-30 disabled:cursor-not-allowed shrink-0">
          <ChevronLeft size={16} />
        </button>
        <button onClick={goForward} disabled={!canForward || loadingDir} title="Forward" aria-label="Forward"
          className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-gray-800 transition-colors disabled:opacity-30 disabled:cursor-not-allowed shrink-0">
          <ChevronRight size={16} />
        </button>
        <button onClick={() => void navigateTo(parentPath(currentPath))} disabled={!canGoUp || loadingDir} title="Up" aria-label="Up one folder"
          className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-gray-800 transition-colors disabled:opacity-30 disabled:cursor-not-allowed shrink-0">
          <FolderUp size={16} />
        </button>
        <button onClick={() => void goHome()} disabled={loadingDir} title={`Home (${homeTarget})`} aria-label="Home"
          className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-gray-800 transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0">
          <House size={16} />
        </button>
        <button onClick={() => void loadDirContent(currentPath)} disabled={loadingDir} title="Refresh" aria-label="Refresh"
          className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-gray-800 transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0">
          <RefreshCw size={16} />
        </button>

        {/* Breadcrumbs, or the path as text to edit (Enter opens it: no Go button needed). */}
        <AddressBar
          currentPath={currentPath}
          root={filesRoot}
          onNavigate={openFromAddressBar}
          navError={navError}
          readNavError={() => useFileStore.getState().navError}
          shortcutBlocked={!!ctxMenu || showBookmarkPopover}
        />

        {/* Bookmark toggle + popover: the quick way to bookmark this folder; the list is in the side panel. */}
        <div className="relative shrink-0">
          <button
            onClick={() => {
              if (isBookmarked) {
                void removeBookmark(currentPath);
              } else {
                setBookmarkName(bookmarkLabel(currentPath));
                setShowBookmarkPopover(true);
              }
            }}
            disabled={!configLoaded}
            title={isBookmarked ? "Remove bookmark" : "Bookmark this path"}
            aria-label={isBookmarked ? "Remove bookmark" : "Bookmark this path"}
            className={`p-1.5 rounded-lg transition-colors shrink-0 disabled:opacity-40 ${isBookmarked ? "text-amber-400 hover:text-amber-300" : "text-gray-400 hover:text-white hover:bg-gray-800"}`}
          >
            <Bookmark size={16} fill={isBookmarked ? "currentColor" : "none"} />
          </button>
          {showBookmarkPopover && (
            <div ref={bookmarkPopoverRef} className="absolute top-full left-0 mt-1 z-50 w-64 bg-gray-800 border border-gray-700 rounded-lg shadow-xl p-3 flex gap-2">
              <input
                autoFocus
                aria-label="Bookmark name"
                value={bookmarkName}
                onChange={(e) => setBookmarkName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    void addBookmark(currentPath, bookmarkName);
                    setShowBookmarkPopover(false);
                  } else if (e.key === "Escape") {
                    setShowBookmarkPopover(false);
                  }
                }}
                placeholder="Bookmark name"
                className="flex-1 bg-gray-700 border border-gray-600 rounded px-2 py-1 text-sm text-white outline-none focus:border-blue-500 transition-colors"
              />
              <button
                onClick={() => {
                  void addBookmark(currentPath, bookmarkName);
                  setShowBookmarkPopover(false);
                }}
                className="p-1.5 rounded text-green-400 hover:text-green-300 hover:bg-gray-700 transition-colors"
                title="Add bookmark"
                aria-label="Add bookmark"
              >
                <Check size={14} />
              </button>
              <button
                onClick={() => setShowBookmarkPopover(false)}
                className="p-1.5 rounded text-gray-400 hover:text-white hover:bg-gray-700 transition-colors"
                title="Cancel"
                aria-label="Cancel"
              >
                <X size={14} />
              </button>
            </div>
          )}
        </div>

        <span aria-hidden="true" className="text-gray-800 hidden sm:inline">|</span>

        <input ref={fileInputRef} type="file" multiple className="hidden"
          onChange={(e) => { handleUpload(e.target.files); e.target.value = ""; }} />
        <button onClick={() => fileInputRef.current?.click()}
          className="px-3 py-1.5 rounded-lg text-xs font-medium bg-gray-800 hover:bg-gray-700 text-gray-300 hover:text-white transition-colors disabled:opacity-50 shrink-0">
          ↑ Upload
        </button>
        <button onClick={() => { setCreatingFolder(true); setNewFolderName(""); }}
          className="px-3 py-1.5 rounded-lg text-xs font-medium bg-gray-800 hover:bg-gray-700 text-gray-300 hover:text-white transition-colors shrink-0">
          + Folder
        </button>

        {/* Filter the current directory. Not recursive: it narrows the listing already
            on screen, so it stays instant and never walks into unknown directories. */}
        <div className="relative shrink-0">
          <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-500 pointer-events-none" />
          <input
            type="text"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape") setFilterQuery(""); }}
            placeholder="Filter this folder…"
            aria-label="Filter files and folders in the current directory"
            className="w-44 pl-8 pr-7 py-1.5 rounded-lg bg-gray-800 border border-gray-700 text-xs text-gray-200
                       placeholder:text-gray-600 focus:outline-none focus:border-violet-500/60 transition-colors"
          />
          {filterQuery !== "" && (
            <button
              onClick={() => setFilterQuery("")}
              title="Clear filter (Esc)"
              aria-label="Clear filter"
              className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-500 hover:text-gray-200 transition-colors"
            >
              <X size={12} />
            </button>
          )}
        </div>

        {filterQuery !== "" && (
          <span className="text-[11px] text-gray-500 shrink-0 tabular-nums" aria-live="polite">
            {shownEntries.length} of {filterableCount}
          </span>
        )}

        <button onClick={() => setViewMode(viewMode === "list" ? "grid" : "list")}
          title={viewMode === "list" ? "Grid view" : "List view"}
          aria-label={viewMode === "list" ? "Grid view" : "List view"}
          className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-gray-800 transition-colors shrink-0">
          {viewMode === "list" ? <LayoutGrid size={16} /> : <List size={16} />}
        </button>

        <button onClick={toggleShowHidden}
          title={showHidden
            ? "Hide dotfiles"
            : `Show dotfiles${hiddenCount > 0 ? ` (${hiddenCount} hidden here)` : ""}`}
          aria-pressed={showHidden}
          aria-label={showHidden ? "Hide hidden files" : "Show hidden files"}
          className={`p-1.5 rounded-lg transition-colors shrink-0 ${showHidden ? "text-white bg-gray-700" : "text-gray-400 hover:text-white hover:bg-gray-800"}`}>
          {showHidden ? <Eye size={16} /> : <EyeOff size={16} />}
        </button>

        <button onClick={() => setConfigOpen(true)} title="File browser settings" aria-label="File browser settings"
          className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-gray-800 transition-colors shrink-0">
          <Settings2 size={16} />
        </button>
      </div>

      {/* Side panel + file listing */}
      <div className="flex-1 flex overflow-hidden">
        <SidePanel id="files-side" label="Side panel" side="left" panel={info} className="w-72 border-r border-gray-800">
          <FileInfoPanel
            currentPath={currentPath}
            entries={shownEntries}
            selectedPaths={selectedPaths}
            onOpenSamba={openSambaManager}
          />
        </SidePanel>

        <main
          ref={listingRef}
          // No top padding under the list: its sticky header has to meet the top edge, as a
          // sticky element stops at the inside of its scroller's padding and rows would show
          // through the gap. The header's own padding keeps the same space before scrolling.
          className={`wp-surface flex-1 min-w-0 px-3 sm:px-5 pb-4 overflow-auto ${viewMode === "list" && !loadingDir ? "" : "pt-4"}`}
          onContextMenu={(e) => { e.preventDefault(); setCtxMenu({ x: e.clientX, y: e.clientY, entry: null }); }}
          // A click on the listing's empty space (not an entry, nor a control) clears the selection.
          onClick={(e) => {
            if (!(e.target instanceof Element) || e.target.closest("[data-entry], input, button, label")) return;
            useFileStore.getState().clearSelection();
          }}
        >
          {loadingDir ? (
            <p className="text-gray-500 text-sm">Loading…</p>
          ) : viewMode === "list" ? (
            <ListingTable {...sharedRowProps} />
          ) : (
            <GridView {...sharedRowProps} />
          )}
        </main>
      </div>

      {/* ── Dialogs ───────────────────────────────────────────────────────── */}

      <SambaManagerDialog open={sambaManagerOpen} currentPath={currentPath} onClose={() => setSambaManagerOpen(false)} />

      <AddShareDialog
        open={!!addShareInitial}
        initialName={addShareInitial?.name}
        initialPath={addShareInitial?.path}
        onClose={() => setAddShareInitial(null)}
      />

      {/* File preview */}
      <Dialog open={!!drawerEntry} title={drawerEntry?.name ?? ""} disableBackdropClose onClose={() => setDrawerEntry(null)} size="xl">
        {drawerEntry && (
          <FilePreview
            entry={drawerEntry} content={fileContent} binary={fileBinary}
            onContentChange={setFileContent} onSave={saveFile} saving={saving} saveMsg={saveMsg}
          />
        )}
      </Dialog>

      {/* Nav error */}
      <Dialog open={!!navError} title="Cannot open path" onClose={() => setNavError("")}
        footer={<button onClick={() => setNavError("")} className="px-4 py-2 rounded-lg text-sm font-medium bg-gray-700 hover:bg-gray-600 text-white transition-colors">OK</button>}>
        {/* whitespace-pre-line: the macOS Full Disk Access message is several lines; every other
            message is one line and renders as before. break-words, not break-all: a long message
            wraps at its spaces and splits only a word that cannot fit (a long path still does). */}
        <p className="text-sm text-gray-300 font-mono break-words whitespace-pre-line">{navError}</p>
      </Dialog>

      {/* Delete confirm */}
      {/* Several entries are listed by name: the menu was opened on one of them, and the
          dialog must not read as if only that one goes. */}
      <ConfirmDialog open={deleteTargets.length > 0} title={deleteTargets.length === 1 ? "Delete" : `Delete ${itemCount(deleteTargets.length)}`}
        message={deleteTargets.length === 1
          ? `Delete "${deleteTargets[0]?.name}"? This cannot be undone.`
          : `Delete these ${itemCount(deleteTargets.length)}? This cannot be undone.`}
        details={deleteTargets.length > 1 && (() => {
          const { shown, more } = summarizeNames(deleteTargets.map(t => t.name));
          return (
            <ul className="mt-3 max-h-48 overflow-y-auto text-sm text-gray-200 font-mono space-y-0.5 break-all">
              {shown.map(n => <li key={n}>{n}</li>)}
              {more > 0 && <li className="text-gray-500 font-sans">and {more} more</li>}
            </ul>
          );
        })()}
        confirmLabel={deleteTargets.length === 1 ? "Delete" : `Delete ${itemCount(deleteTargets.length)}`}
        danger onConfirm={confirmDelete} onCancel={() => setDeleteTargets([])} />

      {/* Remove share confirm */}
      <ConfirmDialog open={!!pendingRemoveShare} title="Remove Share"
        message={`Remove the "${pendingRemoveShare?.name}" share? The folder will not be deleted.`}
        confirmLabel="Remove" danger
        onConfirm={() => {
          if (pendingRemoveShare) {
            void removeShare(pendingRemoveShare.name).then((done) => {
              if (!done) useToastStore.getState().push(useFileStore.getState().sambaError, "error");
            });
          }
          setPendingRemoveShare(null);
        }}
        onCancel={() => setPendingRemoveShare(null)} />

      {/* ChMod */}
      <ChmodDialog
        entry={chmodTarget}
        open={!!chmodTarget}
        onClose={() => setChmodTarget(null)}
        onApplied={() => void loadDirContent(currentPath)}
      />

      {/* Info */}
      <Dialog open={!!infoTarget} title="Info" disableBackdropClose onClose={() => setInfoTarget(null)}
        footer={<button onClick={() => setInfoTarget(null)} className="px-4 py-2 rounded-lg text-sm bg-gray-700 hover:bg-gray-600 text-white transition-colors">Close</button>}>
        {infoTarget && (
          <dl className="space-y-2 text-sm">
            {(
              [
                ["Name",     infoTarget.name],
                ["Path",     infoTarget.path],
                ["Type",     infoTarget.isDir ? "Directory" : `File (.${infoTarget.ext || "?"})`],
                ...(!infoTarget.isDir ? [["Size", formatSize(infoTarget.size)] as [string, string]] : []),
                ["Modified", new Date(infoTarget.modified).toLocaleString()],
                ["Mode",     infoTarget.mode],
                ["UID",      String(infoTarget.uid)],
                ["GID",      String(infoTarget.gid)],
              ] as [string, string][]
            ).map(([label, value]) => (
              <div key={label} className="flex gap-3">
                <dt className="w-20 shrink-0 text-gray-500">{label}</dt>
                <dd className="text-gray-200 font-mono break-all">{value}</dd>
              </div>
            ))}
            {/* A folder's size takes a walk through it (du): worked out only when asked. */}
            {infoTarget.isDir && (
              <div className="flex gap-3 items-center">
                <dt className="w-20 shrink-0 text-gray-500">Size</dt>
                <dd className="text-gray-200 font-mono">
                  {folderSizes[infoTarget.path] ?? (
                    <button type="button" onClick={() => void calculateFolderSize(infoTarget.path)}
                      className="inline-flex items-center gap-1.5 px-2 py-1 pointer-coarse:min-h-11 rounded-md font-sans text-xs bg-gray-800 hover:bg-gray-700 text-gray-300">
                      <FolderSearch size={12} aria-hidden="true" /> Calculate size
                    </button>
                  )}
                </dd>
              </div>
            )}
          </dl>
        )}
      </Dialog>

      {/* Compress / extract: a server job, followed here and in the top bar's Jobs menu. */}
      <Dialog open={!!archiveJob} title={archiveJob?.title ?? ""} onClose={() => setArchiveJob(null)}
        footer={<button onClick={() => setArchiveJob(null)} className="px-4 py-2 rounded-lg text-sm font-medium bg-gray-700 hover:bg-gray-600 text-white transition-colors min-h-11 sm:min-h-0">Close</button>}>
        {archiveJob && <JobView jobId={archiveJob.id} logHeight="h-40" />}
      </Dialog>

      {/* Mounted per file, like the picker below: it loads the tags when it mounts. */}
      {id3Target && (
        <Id3EditorDialog key={id3Target.path} path={id3Target.path} onClose={() => setId3Target(null)} />
      )}

      {/* Mounted per opening, so nothing of a previous one (its folder above all) carries over. */}
      {extractToEntry && (
        <PathPickerDialog
          key={extractToEntry.path}
          open
          title={`Extract ${extractToEntry.name} to…`}
          initialPath={currentPath}
          requireListed
          onSelect={(dest) => { const e = extractToEntry; setExtractToEntry(null); void extract(e, dest); }}
          onClose={() => setExtractToEntry(null)}
        />
      )}

      <RenameDialogs />
      <WrapFolderDialogs />

      <UploadProgressDialog />
      <OperationProgressDialog />

      <FileBrowserConfigDialog open={configOpen} onClose={() => setConfigOpen(false)} />

      {/* Copy to… / Move to…: a destination picked in the folder browser, then the paste's own job. */}
      {transferring && (
        <FolderBrowserDialog
          title={`${transferring.op === "copy" ? "Copy" : "Move"} ${transferring.entries.length === 1 ? `“${transferring.entries[0]!.name}”` : itemCount(transferring.entries.length)} to…`}
          initialPath={currentPath}
          verb={transferring.op === "copy" ? "Copy" : "Move"}
          requireListed
          problem={(dest) => transferProblem(transferring.op, transferring.entries.map(e => e.path), dest)}
          onChoose={(dest) => { void transfer(transferring.op, transferring.entries.map(e => e.path), dest); }}
          onClose={() => setTransferring(null)}
        />
      )}

      {/* Context menu */}
      {ctxMenu && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          fromKeyboard={ctxMenu.keyboard}
          label={ctxMenu.entry ? `Actions for ${ctxMenu.entry.name}` : "Actions for this folder"}
          onClose={() => setCtxMenu(null)}
        >
          {ctxMenu.entry && menuInput ? (
            <>
              {/* With several checked, say which entry the single-entry actions (Open,
                  Info…) act on; the counted ones act on all of them. */}
              {ctxTargets.length > 1 && (
                <p className="px-3 pt-1 pb-1.5 text-[11px] text-gray-400 max-w-56 truncate" title={ctxMenu.entry.name}>
                  {ctxMenu.entry.name} · {ctxTargets.length} checked
                </p>
              )}
              <CtxIconRow label="Quick actions">
                {iconRow(menuInput).map(b => (
                  <CtxIconButton key={b.id} label={b.label} icon={ROW_ICONS[b.id]} disabled={b.disabled} reason={b.reason}
                    danger={b.id === "delete"} onClick={() => runRowButton(b.id, menuInput)} />
                ))}
              </CtxIconRow>
              <CtxSep />
              {entryMenu(menuInput).map((node, i) => node.kind === "separator" ? <CtxSep key={`sep-${i}`} />
                : node.kind === "group" ? (
                  <CtxSubmenu key={node.id} label={node.label} icon={GROUP_ICONS[node.id]}>
                    {node.items.map(it => <CtxItem key={it.id} label={it.label} icon={ITEM_ICONS[it.id]} onClick={() => runItem(it.id)} />)}
                  </CtxSubmenu>
                ) : (
                  <CtxItem key={node.id} label={node.label} icon={ITEM_ICONS[node.id]} onClick={() => runItem(node.id)} />
                ))}
            </>
          ) : (
            <>
              <CtxItem label="New Folder"    icon={<FolderPlus size={14} />} onClick={() => { setCreatingFolder(true); setNewFolderName(""); setCtxMenu(null); }} />
              <CtxItem label="Upload files…" icon={<Upload      size={14} />} onClick={() => { fileInputRef.current?.click(); setCtxMenu(null); }} />
              {clipboard && (
                <CtxItem label={`Paste ${itemCount(clipboard.paths.length)} Here`} icon={<ClipboardPaste size={14} />}
                  onClick={() => { void pasteClipboard(currentPath); setCtxMenu(null); }} />
              )}
            </>
          )}
        </ContextMenu>
      )}
    </div>
  );
}
