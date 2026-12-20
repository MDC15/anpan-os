import { useRef, useEffect, useState, useMemo } from "react";
import { useFileStore, visibleEntries }  from "../stores/fileStore";
import { useStacksStore } from "../stores/stacksStore";
import { useSystemStore } from "../stores/systemStore";
import { TopBar }        from "./home/TopBar";
import { ChevronLeft, ChevronRight, FolderUp, House, LayoutGrid, List,
         FolderOpen, FolderInput, Pencil, Download, Archive, PackageOpen, ShieldCheck, Info,
         Trash2, FolderPlus, Upload, Network, Share2, FolderMinus,
         Copy, Scissors, ClipboardPaste, PanelRight, FolderSearch, RefreshCw,
         Bookmark, X, Settings, Settings2, Check, Eye, EyeOff, AudioLines, Search, Tags } from "lucide-react";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Dialog }        from "../components/Dialog";
import { SidePanel, useSidePanel } from "../components/SidePanel";
import type { FileEntry } from "./files/types";
import { contextTargets, formatSize, isExtractable, itemCount, selectionWithContextEntry, summarizeNames } from "./files/helpers";
import { JobView }       from "../components/JobView";
import { PathPickerDialog } from "../components/PathPickerDialog";
import { CtxItem, CtxSep } from "./files/ContextMenu";
import { FilePreview }   from "./files/FilePreview";
import { ChmodDialog }   from "./files/ChmodDialog";
import { ListingTable }  from "./files/ListingTable";
import { GridView }      from "./files/GridView";
import { SambaSection }  from "./files/SambaSection";
import { SambaManagerDialog } from "./files/SambaManagerDialog";
import { AddShareDialog }     from "./files/AddShareDialog";
import { UploadProgressDialog } from "./files/UploadProgressDialog";
import { OperationProgressDialog } from "./files/OperationProgressDialog";
import { FileInfoPanel }  from "./files/FileInfoPanel";
import { FileBrowserConfigDialog } from "./files/FileBrowserConfigDialog";
import { Id3EditorDialog } from "./files/Id3EditorDialog";

/**
 * Render the main file manager UI including navigation controls, file listing (list/grid), right-side info panel, Samba controls, and all related dialogs and context menus.
 *
 * @param onNavigate - Callback invoked when a top-bar navigation action requests navigating to a different app route; receives the target path.
 * @returns The Files page React element.
 */

export function FilesPage({ onNavigate }: { onNavigate: (path: string) => void }) {
  const {
    // Nav
    currentPath, addressValue, entries, loadingDir, navError, navHistory, homePath,
    navigateTo, loadDirContent, goBack, goForward, setAddressValue, setNavError,
    // Preview
    drawerEntry, fileContent, fileBinary, saving, saveMsg,
    setDrawerEntry, setFileContent, openFile, saveFile,
    // Rename
    renamingPath, renameValue, setRenamingPath, setRenameValue, commitRename,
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
    clipboard, setClipboard, pasteClipboard, calculateFolderSize,
    // Samba
    shares, sambaSetupPresent, setRemoveShareTarget, removeShare,
    // Config / bookmarks
    fileBrowserConfig, toggleBookmark,
  } = useFileStore();

  const version = useStacksStore(s => s.version);
  const { isRoot, hasBin } = useSystemStore();
  const sambaEnabled = isRoot && hasBin("smbd");

  const [sambaManagerOpen, setSambaManagerOpen] = useState(false);
  const [pendingRemoveShare, setPendingRemoveShare] = useState<(typeof shares)[number] | null>(null);
  const [addShareInitial, setAddShareInitial] = useState<{ name: string; path: string } | null>(null);

  const info = useSidePanel("files-panel-open");
  const panelOpen = info.open;

  const [configOpen,           setConfigOpen]           = useState(false);
  const [showBookmarkPopover,  setShowBookmarkPopover]  = useState(false);
  const [bookmarkName,         setBookmarkName]         = useState("");

  const isBookmarked = fileBrowserConfig.bookmarks.some(b => b.path === currentPath);

  const togglePanel = info.toggle;
  // On a phone the Info drawer covers the page and makes it inert: it steps aside for a new
  // folder, which is what picking a drive there is for, and for an error to read and dismiss.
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

  const canBack    = navHistory.idx > 0;
  const canForward = navHistory.idx < navHistory.stack.length - 1;

  // ── Row helpers ───────────────────────────────────────────────────────────

  function handleRowClick(e: React.MouseEvent, entry: FileEntry) {
    if (renamingPath === entry.path) return;
    if (e.ctrlKey || e.metaKey) {
      toggleSelect(entry.path);
      return;
    }
    useFileStore.setState({ selectedPaths: new Set() });
    if (entry.isDir) void navigateTo(entry.path);
    else void openFile(entry);
  }

  /**
   * Open the context menu on `entry`, adding it to the checked entries (see
   * selectionWithContextEntry). Opened from the keyboard (the menu key, or Shift+F10 on a
   * row's checkbox) the event has no pointer position, so the menu goes under the row.
   */
  function handleRowCtx(e: React.MouseEvent, entry: FileEntry) {
    e.preventDefault(); e.stopPropagation();
    const state = useFileStore.getState();
    const selected = selectionWithContextEntry(state.selectedPaths, entry.path);
    if (selected !== state.selectedPaths) useFileStore.setState({ selectedPaths: selected });
    let { clientX: x, clientY: y } = e;
    if (x === 0 && y === 0) {
      const box = e.currentTarget.getBoundingClientRect();
      x = box.left + 24;
      y = box.bottom;
    }
    setCtxMenu({ x, y, entry, targets: contextTargets(state.entries, selected, entry) });
  }

  /**
   * What the menu's multi-entry actions (Copy, Cut, Compress, Delete) apply to: the entries
   * checked when it opened, the right-clicked one included. Single-entry actions use
   * `ctxMenu.entry`.
   */
  const ctxTargets: FileEntry[] = ctxMenu?.entry ? (ctxMenu.targets ?? [ctxMenu.entry]) : [];
  const ctxPaths = ctxTargets.map(e => e.path);
  /** " 4 items" after a multi-entry action's name when it applies to more than one. */
  const ctxCount = ctxTargets.length > 1 ? ` ${itemCount(ctxTargets.length)}` : "";

  /** The archive "Extract to…" is choosing a folder for. */
  const [extractToEntry, setExtractToEntry] = useState<FileEntry | null>(null);
  /** The MP3 whose tags are open in the ID3 editor. */
  const [id3Target, setId3Target] = useState<FileEntry | null>(null);

  // All shared paths (including external) — used for visual badge on FileIcon
  const allSharedPaths = new Set(shares.map(s => s.path));
  // Only anpan-managed paths — used to gate "Remove Share" vs "Share…" actions
  const managedSharedPaths = new Set(shares.filter(s => s.source === "anpan").map(s => s.path));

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
    entries: shownEntries, creatingFolder, newFolderName, renamingPath, renameValue, selectedPaths,
    sharedPaths: allSharedPaths, clipboard,
    onRowClick: handleRowClick, onRowCtx: handleRowCtx,
    onRenameChange: setRenameValue, onRenameCommit: commitRename,
    onRenameCancel: () => setRenamingPath(null),
    onFolderNameChange: setNewFolderName, onFolderCommit: commitNewFolder,
    onFolderCancel: () => setCreatingFolder(false),
    onToggleSelect: toggleSelect, onToggleSelectAll: toggleSelectAll,
  };

  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="min-h-screen bg-gray-950 text-white flex flex-col">

      <TopBar
        version={version}
        onNavigate={onNavigate}
        currentPath="/files"
        showUpdates={false}
      />

      {/* Toolbar */}
      <div className="px-3 sm:px-5 py-3 flex flex-wrap items-center gap-2 border-b border-gray-900">
        <button onClick={goBack} disabled={!canBack || loadingDir} title="Back"
          className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-gray-800 transition-colors disabled:opacity-30 disabled:cursor-not-allowed shrink-0">
          <ChevronLeft size={16} />
        </button>
        <button onClick={goForward} disabled={!canForward || loadingDir} title="Forward"
          className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-gray-800 transition-colors disabled:opacity-30 disabled:cursor-not-allowed shrink-0">
          <ChevronRight size={16} />
        </button>
        <button onClick={() => { const p = currentPath.replace(/\/+$/, ""); navigateTo(p.replace(/\/[^/]+$/, "") || "/"); }} disabled={currentPath === "/" || loadingDir} title="Up"
          className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-gray-800 transition-colors disabled:opacity-30 disabled:cursor-not-allowed shrink-0">
          <FolderUp size={16} />
        </button>
        <button onClick={() => navigateTo(homePath)} disabled={loadingDir} title="Home"
          className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-gray-800 transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0">
          <House size={16} />
        </button>
        <button onClick={() => void loadDirContent(currentPath)} disabled={loadingDir} title="Refresh"
          className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-gray-800 transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0">
          <RefreshCw size={16} />
        </button>

        <input
          value={addressValue}
          onChange={(e) => setAddressValue(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") navigateTo(addressValue); }}
          spellCheck={false}
          className="flex-1 min-w-0 basis-48 bg-gray-900 border border-gray-700 rounded-lg px-3 py-1.5 text-sm text-gray-200 font-mono outline-none focus:border-blue-500 transition-colors"
          placeholder="/path/to/directory"
          aria-label="Path"
        />
        <button onClick={() => navigateTo(addressValue)} disabled={loadingDir}
          className="px-3 py-1.5 rounded-lg text-xs font-medium bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50 shrink-0">
          Go
        </button>

        {/* Bookmark toggle + popover */}
        <div className="relative shrink-0">
          <button
            onClick={() => {
              if (isBookmarked) {
                void toggleBookmark(currentPath);
              } else {
                const segments = currentPath.split("/").filter(Boolean);
                setBookmarkName(segments[segments.length - 1] ?? currentPath);
                setShowBookmarkPopover(true);
              }
            }}
            title={isBookmarked ? "Remove bookmark" : "Bookmark this path"}
            className={`p-1.5 rounded-lg transition-colors shrink-0 ${isBookmarked ? "text-amber-400 hover:text-amber-300" : "text-gray-400 hover:text-white hover:bg-gray-800"}`}
          >
            <Bookmark size={16} fill={isBookmarked ? "currentColor" : "none"} />
          </button>
          {showBookmarkPopover && (
            <div ref={bookmarkPopoverRef} className="absolute top-full left-0 mt-1 z-50 w-64 bg-gray-800 border border-gray-700 rounded-lg shadow-xl p-3 flex gap-2">
              <input
                autoFocus
                value={bookmarkName}
                onChange={(e) => setBookmarkName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    void toggleBookmark(currentPath, bookmarkName.trim() || undefined);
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
                  void toggleBookmark(currentPath, bookmarkName.trim() || undefined);
                  setShowBookmarkPopover(false);
                }}
                className="p-1.5 rounded text-green-400 hover:text-green-300 hover:bg-gray-700 transition-colors"
                title="Add bookmark"
              >
                <Check size={14} />
              </button>
              <button
                onClick={() => setShowBookmarkPopover(false)}
                className="p-1.5 rounded text-gray-400 hover:text-white hover:bg-gray-700 transition-colors"
                title="Cancel"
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

        <button
          disabled={!sambaEnabled}
          onClick={() => setSambaManagerOpen(true)}
          title={sambaEnabled ? "Samba Manager" : !isRoot ? "Requires root" : "smbd not found"}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-gray-800 hover:bg-gray-700 text-gray-300 hover:text-white transition-colors shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <Network size={13} />
          Samba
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

        <button onClick={togglePanel} title={panelOpen ? "Hide info panel" : "Show info panel"}
          aria-label="Info panel" aria-expanded={panelOpen} aria-controls="files-info"
          className={`p-1.5 rounded-lg transition-colors shrink-0 ${panelOpen && info.wide ? "text-white bg-gray-700" : "text-gray-400 hover:text-white hover:bg-gray-800"}`}>
          <PanelRight size={16} />
        </button>

        <button onClick={() => setConfigOpen(true)} title="File browser settings"
          className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-gray-800 transition-colors shrink-0">
          <Settings2 size={16} />
        </button>
      </div>

      {/* Bookmark chips bar */}
      {fileBrowserConfig.bookmarks.length > 0 && (
        <div className="px-5 py-1.5 flex items-center gap-2 border-b border-gray-900 overflow-x-auto scrollbar-thin">
          {fileBrowserConfig.bookmarks.map((bm) => (
            <div key={bm.path} className="group relative flex items-center shrink-0">
              <button
                onClick={() => void navigateTo(bm.path)}
                className={`flex items-center gap-1.5 pl-2.5 pr-6 py-1 rounded-full text-xs font-medium transition-colors
                  ${currentPath === bm.path
                    ? "bg-amber-500/20 text-amber-300 border border-amber-500/30"
                    : "bg-gray-800 text-gray-300 hover:text-white hover:bg-gray-700 border border-gray-700"
                  }`}
              >
                <Bookmark size={10} fill={currentPath === bm.path ? "currentColor" : "none"} />
                {bm.name}
              </button>
              <button
                onClick={() => void toggleBookmark(bm.path)}
                className="absolute right-1.5 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 no-hover:opacity-100 transition-opacity text-gray-500 hover:text-red-400"
                title="Remove bookmark"
                aria-label={`Remove bookmark ${bm.name}`}
              >
                <X size={10} />
              </button>
            </div>
          ))}
          <button
            onClick={() => setConfigOpen(true)}
            className="shrink-0 p-1 rounded-full text-gray-600 hover:text-gray-400 transition-colors"
            title="Manage bookmarks"
          >
            <Settings size={13} />
          </button>
        </div>
      )}

      {/* File listing + right panel */}
      <div className="flex flex-1 overflow-hidden">
        <div
          className="flex-1 min-w-0 px-3 sm:px-5 py-4 overflow-auto"
          onContextMenu={(e) => { e.preventDefault(); setCtxMenu({ x: e.clientX, y: e.clientY, entry: null }); }}
        >
          {loadingDir ? (
            <p className="text-gray-500 text-sm">Loading…</p>
          ) : viewMode === "list" ? (
            <ListingTable {...sharedRowProps} />
          ) : (
            <GridView {...sharedRowProps} />
          )}
        </div>

        <SidePanel id="files-info" label="Info" side="right" panel={info} className="w-72 border-l border-gray-800">
          <FileInfoPanel
            currentPath={currentPath}
            entries={shownEntries}
            selectedPaths={selectedPaths}
          />
        </SidePanel>
      </div>

      <SambaSection />

      {/* ── Dialogs ───────────────────────────────────────────────────────── */}

      <SambaManagerDialog open={sambaManagerOpen} onClose={() => setSambaManagerOpen(false)} />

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
        <p className="text-sm text-gray-300 font-mono break-all">{navError}</p>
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
          if (pendingRemoveShare) { setRemoveShareTarget(pendingRemoveShare); void removeShare(); }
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

      <UploadProgressDialog />
      <OperationProgressDialog />

      <FileBrowserConfigDialog open={configOpen} onClose={() => setConfigOpen(false)} />

      {/* Context menu */}
      {ctxMenu && (
        <>
          <div
            className="fixed inset-0 z-90"
            tabIndex={-1}
            ref={(el) => el?.focus()}
            onClick={() => setCtxMenu(null)}
            onKeyDown={(e) => { if (e.key === "Escape") setCtxMenu(null); }}
            onContextMenu={(e) => { e.preventDefault(); setCtxMenu(null); }}
          />
          <div
            className="fixed z-91 min-w-42 bg-gray-800 border border-gray-700 rounded-lg shadow-2xl py-1 overflow-y-auto"
            // A file's menu is taller than a phone's screen below most rows: it is kept on
            // screen and scrolls rather than running off the bottom.
            style={(() => {
              const top = Math.max(8, Math.min(ctxMenu.y, window.innerHeight - 260));
              return { left: Math.max(8, Math.min(ctxMenu.x, window.innerWidth - 180)), top, maxHeight: window.innerHeight - top - 8 };
            })()}
          >
            {ctxMenu.entry ? (
              <>
                {/* With several checked, say which entry the single-entry actions (Open,
                    Rename, Info…) act on; the counted ones act on all of them. */}
                {ctxTargets.length > 1 && (
                  <>
                    <p className="px-3 pt-1 pb-1.5 text-[11px] text-gray-400 max-w-56 truncate" title={ctxMenu.entry.name}>
                      {ctxMenu.entry.name} · {ctxTargets.length} checked
                    </p>
                    <CtxSep />
                  </>
                )}
                <CtxItem label="Open"   icon={<FolderOpen   size={14} />} onClick={() => { const e = ctxMenu.entry!; setCtxMenu(null); e.isDir ? void navigateTo(e.path) : void openFile(e); }} />
                <CtxItem label="Rename" icon={<Pencil        size={14} />} onClick={() => { const e = ctxMenu.entry!; setRenamingPath(e.path); setRenameValue(e.name); setCtxMenu(null); }} />
                <CtxSep />
                <CtxItem label={`Copy${ctxCount}`} icon={<Copy size={14} />} onClick={() => {
                  setClipboard("copy", ctxPaths); setCtxMenu(null);
                }} />
                <CtxItem label={`Cut${ctxCount}`}  icon={<Scissors size={14} />} onClick={() => {
                  setClipboard("cut", ctxPaths); setCtxMenu(null);
                }} />
                <CtxSep />
                {!ctxMenu.entry.isDir && (
                  <CtxItem label="Download"    icon={<Download    size={14} />} onClick={() => { window.open(`/api/files/download?path=${encodeURIComponent(ctxMenu.entry!.path)}`); setCtxMenu(null); }} />
                )}
                <CtxItem label={ctxCount ? `Compress${ctxCount} to zip` : "Compress to zip"} icon={<Archive size={14} />} onClick={() => { setCtxMenu(null); void compress(ctxPaths); }} />
                {!ctxMenu.entry.isDir && isExtractable(ctxMenu.entry.name) && (
                  <>
                    <CtxItem label="Extract here" icon={<PackageOpen size={14} />} onClick={() => { const e = ctxMenu.entry!; setCtxMenu(null); void extract(e); }} />
                    <CtxItem label="Extract to…"  icon={<FolderInput size={14} />} onClick={() => { const e = ctxMenu.entry!; setCtxMenu(null); setExtractToEntry(e); }} />
                  </>
                )}
                {ctxMenu.entry.ext === "flac" && (
                  <CtxItem label="Convert to MP3" icon={<AudioLines size={14} />} onClick={() => { const e = ctxMenu.entry!; setCtxMenu(null); void convertFlac(e.path); }} />
                )}
                {!ctxMenu.entry.isDir && ctxMenu.entry.ext === "mp3" && (
                  <CtxItem label="Edit ID3 tags…" icon={<Tags size={14} />} onClick={() => { setId3Target(ctxMenu.entry!); setCtxMenu(null); }} />
                )}
                {ctxMenu.entry.isDir && (
                  <CtxItem label="Convert FLACs to MP3" icon={<AudioLines size={14} />} onClick={() => { const e = ctxMenu.entry!; setCtxMenu(null); void convertFlacFolder(e.path); }} />
                )}
                <CtxSep />
                <CtxItem label="Permissions…" icon={<ShieldCheck  size={14} />} onClick={() => { setChmodTarget(ctxMenu.entry!); setCtxMenu(null); }} />
                <CtxItem label="Info"          icon={<Info         size={14} />} onClick={() => { setInfoTarget(ctxMenu.entry!); setCtxMenu(null); }} />
                {ctxMenu.entry.isDir && (
                  <CtxItem label="Calculate size" icon={<FolderSearch size={14} />} onClick={() => {
                    void calculateFolderSize(ctxMenu.entry!.path);
                    if (!panelOpen) togglePanel();
                    setCtxMenu(null);
                  }} />
                )}
                {sambaEnabled && sambaSetupPresent && ctxMenu.entry.isDir && (
                  managedSharedPaths.has(ctxMenu.entry.path) ? (
                    <CtxItem label="Remove Share" icon={<FolderMinus size={14} />} onClick={() => {
                      const e = ctxMenu.entry!;
                      const share = shares.find(s => s.path === e.path && s.source === "anpan");
                      if (share) setPendingRemoveShare(share);
                      setCtxMenu(null);
                    }} />
                  ) : (
                    <CtxItem label="Share…" icon={<Share2 size={14} />} onClick={() => {
                      const e = ctxMenu.entry!;
                      setAddShareInitial({ name: e.name.toLowerCase().replace(/[^a-z0-9]/g, "-"), path: e.path });
                      setCtxMenu(null);
                    }} />
                  )
                )}
                <CtxSep />
                <CtxItem label={`Delete${ctxCount}…`} danger icon={<Trash2       size={14} />} onClick={() => {
                  setDeleteTargets(ctxTargets);
                  setCtxMenu(null);
                }} />
              </>
            ) : (
              <>
                <CtxItem label="New Folder"    icon={<FolderPlus size={14} />} onClick={() => { setCreatingFolder(true); setNewFolderName(""); setCtxMenu(null); }} />
                <CtxItem label="Upload files…" icon={<Upload      size={14} />} onClick={() => { fileInputRef.current?.click(); setCtxMenu(null); }} />
                {clipboard && (
                  <CtxItem label={`Paste ${clipboard.paths.length} item(s)`} icon={<ClipboardPaste size={14} />}
                    onClick={() => { void pasteClipboard(currentPath); setCtxMenu(null); }} />
                )}
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}
