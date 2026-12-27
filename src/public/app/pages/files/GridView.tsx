import { FileIcon } from "./FileIcon";
import type { RowProps } from "./ListingTable";

/** Tiles from this one on are laid out only when scrolled near; see DEFER_ROWS_FROM. */
const DEFER_TILES_FROM = 80;
/** The deferred tiles' estimated height: padding, a 30 px icon, the gap and one line of name. */
const DEFERRED_TILE = "[content-visibility:auto] [contain-intrinsic-size:auto_none_auto_86px]";

// ─── Grid view ────────────────────────────────────────────────────────────────

export function GridView(props: RowProps) {
  const { entries, creatingFolder, newFolderName, selectedPaths, sharedPaths,
          clipboard, onRowClick, onRowOpen, onRowCtx,
          onFolderNameChange, onFolderCommit, onFolderCancel,
          onToggleSelect } = props;

  const anySelected = selectedPaths.size > 0;

  return (
    <div className="space-y-2">
      {creatingFolder && (
        <input autoFocus value={newFolderName} onChange={(e) => onFolderNameChange(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") onFolderCommit(); if (e.key === "Escape") onFolderCancel(); }}
          onBlur={onFolderCommit} placeholder="Folder name…"
          className="bg-gray-800 border border-gray-600 rounded px-2 py-1 text-sm text-white outline-none w-48" />
      )}
      {entries.length === 0 && !creatingFolder && (
        <p className="py-6 text-center text-gray-600 text-xs">Empty directory</p>
      )}
      <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(96px, 1fr))" }}>
        {entries.map((entry, i) => {
          const isSelected = selectedPaths.has(entry.path);
          const isCut = clipboard?.op === "cut" && clipboard.paths.includes(entry.path);
          return (
            <div key={entry.path}
              data-entry
              onClick={(e) => onRowClick(e, entry)}
              onDoubleClick={() => onRowOpen(entry)}
              // Enter on the row (from its checkbox, the one part of it the keyboard reaches) opens it.
              onKeyDown={(e) => { if (e.key === "Enter" && !e.altKey && !e.ctrlKey && !e.metaKey) { e.preventDefault(); onRowOpen(entry); } }}
              onContextMenu={(e) => onRowCtx(e, entry)}
              className={`relative group flex flex-col items-center gap-2 p-3 rounded-xl cursor-pointer transition-colors select-none ${
                isSelected ? "bg-blue-950 hover:bg-blue-900" : "hover:bg-gray-800"
              } ${isCut ? "opacity-40" : ""} ${i >= DEFER_TILES_FROM ? DEFERRED_TILE : ""}`}
            >
              <input type="checkbox" checked={isSelected}
                onChange={() => onToggleSelect(entry.path)}
                onClick={(e) => e.stopPropagation()}
                // A double-click is its own event: stopping the click does not stop it from opening the entry.
                onDoubleClick={(e) => e.stopPropagation()}
                className={`absolute top-1.5 left-1.5 w-3.5 h-3.5 pointer-coarse:w-5 pointer-coarse:h-5 rounded accent-blue-500 cursor-pointer transition-opacity ${
                  anySelected ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 no-hover:opacity-100 focus-visible:opacity-100"
                }`}
              />
              <FileIcon entry={entry} size="lg" shared={sharedPaths?.has(entry.path)} />
              <span className="text-xs text-gray-300 text-center w-full truncate leading-tight">{entry.name}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
