import { FileIcon } from "./FileIcon";
import { formatSize, formatDate } from "./helpers";
import type { FileEntry } from "./types";

// ─── Shared row-editing props ─────────────────────────────────────────────────

export interface RowProps {
  entries:           FileEntry[];
  creatingFolder:    boolean;
  newFolderName:     string;
  selectedPaths:     Set<string>;
  sharedPaths?:      Set<string>;
  clipboard?:        { op: "copy" | "cut"; paths: string[] } | null;
  /** A click on an entry: select, toggle, extend, or (a tap on a touch screen) open. */
  onRowClick:        (e: React.MouseEvent, entry: FileEntry) => void;
  /** Open an entry: a double-click, or Enter on its row. */
  onRowOpen:         (entry: FileEntry) => void;
  onRowCtx:          (e: React.MouseEvent, entry: FileEntry) => void;
  onFolderNameChange: (v: string) => void;
  onFolderCommit:    () => void;
  onFolderCancel:    () => void;
  onToggleSelect:    (path: string) => void;
  onToggleSelectAll: () => void;
}

// ─── List view ────────────────────────────────────────────────────────────────

/**
 * Rows from this one on are laid out and painted only when scrolled near (CSS
 * `content-visibility: auto`), with an estimated height kept meanwhile so the scrollbar does
 * not jump. The first screenful renders as usual: deferring what is in view only delays it.
 */
export const DEFER_ROWS_FROM = 60;
/** The deferred rows' style: the estimate is one row (py-2 around a 20 px line, and its border). */
const DEFERRED_ROW = "[content-visibility:auto] [contain-intrinsic-size:auto_none_auto_37px]";

/** The columns: checkbox, name, type, size, modified; type and modified only from `sm` up. */
const COLUMNS = "grid grid-cols-[2rem_minmax(0,1fr)_5rem] sm:grid-cols-[2rem_minmax(0,1fr)_4rem_5rem_5rem] pointer-coarse:grid-cols-[2.75rem_minmax(0,1fr)_5rem] sm:pointer-coarse:grid-cols-[2.75rem_minmax(0,1fr)_4rem_5rem_5rem] items-center";

/**
 * The folder as a list. A grid of rows with table roles rather than a <table>: table rows
 * cannot use `content-visibility`, which lets a folder of thousands of entries skip laying out
 * the rows that are off screen.
 */
export function ListingTable(props: RowProps) {
  const { entries, creatingFolder, newFolderName, selectedPaths, sharedPaths,
          clipboard, onRowClick, onRowOpen, onRowCtx,
          onFolderNameChange, onFolderCommit, onFolderCancel,
          onToggleSelect, onToggleSelectAll } = props;

  const allSelected  = entries.length > 0 && entries.every(e => selectedPaths.has(e.path));
  const someSelected = entries.some(e => selectedPaths.has(e.path));
  const anySelected  = selectedPaths.size > 0;
  const cutPaths     = clipboard?.op === "cut" ? new Set(clipboard.paths) : null;

  return (
    <div role="table" aria-label="Files" className="w-full text-sm">
      {/* Stays at the top of the listing while it scrolls (the listing scrolls on its own, below
          the toolbar), opaque in the page's color so rows pass under it. */}
      <div role="rowgroup" className="sticky top-0 z-10 bg-gray-950 border-b border-gray-800">
        <div role="row" className={`${COLUMNS} text-left text-gray-600 text-xs uppercase tracking-wide pt-4 pb-2`}>
          <span role="columnheader" className="pr-3">
            <input
              ref={(el) => { if (el) el.indeterminate = someSelected && !allSelected; }}
              type="checkbox" checked={allSelected} onChange={onToggleSelectAll}
              aria-label="Select all"
              className="w-3.5 h-3.5 rounded accent-blue-500 cursor-pointer"
            />
          </span>
          <span role="columnheader" className="pr-4 font-medium">Name</span>
          <span role="columnheader" className="pr-4 font-medium hidden sm:block">Type</span>
          <span role="columnheader" className="pr-4 font-medium text-right">Size</span>
          <span role="columnheader" className="font-medium text-right hidden sm:block">Modified</span>
        </div>
      </div>
      <div role="rowgroup">
        {creatingFolder && (
          <div role="row" className="py-1">
            <span role="cell">
              <input autoFocus value={newFolderName} onChange={(e) => onFolderNameChange(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") onFolderCommit(); if (e.key === "Escape") onFolderCancel(); }}
                onBlur={onFolderCommit} placeholder="Folder name…" aria-label="New folder name"
                className="bg-gray-800 border border-gray-600 rounded px-2 py-1 text-sm text-white outline-none w-48" />
            </span>
          </div>
        )}
        {entries.length === 0 && !creatingFolder && (
          <div role="row"><span role="cell" className="block py-6 text-center text-gray-600 text-xs">Empty directory</span></div>
        )}
        {entries.map((entry, i) => {
          const isSelected = selectedPaths.has(entry.path);
          const isCut = cutPaths?.has(entry.path) ?? false;
          return (
            <div key={entry.path}
              role="row"
              aria-selected={isSelected}
              data-entry
              onClick={(e) => onRowClick(e, entry)}
              onDoubleClick={() => onRowOpen(entry)}
              // Enter on the row (from its checkbox, the one part of it the keyboard reaches) opens it.
              onKeyDown={(e) => { if (e.key === "Enter" && !e.altKey && !e.ctrlKey && !e.metaKey) { e.preventDefault(); onRowOpen(entry); } }}
              onContextMenu={(e) => onRowCtx(e, entry)}
              className={`${COLUMNS} group border-t border-gray-900 transition-colors cursor-pointer select-none ${
                isSelected ? "bg-blue-950 hover:bg-blue-900" : "hover:bg-gray-900"
              } ${isCut ? "opacity-40" : ""} ${i >= DEFER_ROWS_FROM ? DEFERRED_ROW : ""}`}
            >
              {/* The whole cell toggles the checkbox: on a touch screen, where a tap on the row
                  opens it, this is how an entry is selected, and the checkbox alone is small. */}
              <label role="cell" className="self-stretch py-2 pr-3 flex items-center cursor-pointer" onClick={(e) => e.stopPropagation()}
                // A double-click is its own event: stopping the click does not stop it from opening the entry.
                onDoubleClick={(e) => e.stopPropagation()}>
                <input type="checkbox" checked={isSelected}
                  onChange={() => onToggleSelect(entry.path)}
                  aria-label={`Select ${entry.name}`}
                  className={`w-3.5 h-3.5 pointer-coarse:w-5 pointer-coarse:h-5 rounded accent-blue-500 cursor-pointer transition-opacity ${
                    anySelected ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 no-hover:opacity-100 focus-visible:opacity-100"
                  }`}
                />
              </label>
              <span role="cell" className="py-2 pr-4 min-w-0">
                <span className="flex items-center gap-2 min-w-0">
                  <FileIcon entry={entry} shared={sharedPaths?.has(entry.path)} />
                  <span className="min-w-0 text-gray-200 break-words">{entry.name}</span>
                </span>
              </span>
              <span role="cell" className="py-2 pr-4 text-gray-500 hidden sm:block truncate">{entry.isDir ? "dir" : (entry.ext || "—")}</span>
              <span role="cell" className="py-2 pr-4 text-gray-500 text-right">{entry.isDir ? "—" : formatSize(entry.size)}</span>
              <span role="cell" className="py-2 text-gray-500 text-right hidden sm:block">{formatDate(entry.modified)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
