import { useEffect, useId, useRef, useState } from "react";
import { Bookmark, BookmarkPlus, Check, Pencil, Trash2, X } from "lucide-react";
import { bookmarkLabel, useFileStore } from "../../stores/fileStore";

const cardClass  = "bg-gray-900 border border-gray-800 rounded-xl p-4 space-y-2";
const labelClass = "text-[10px] font-semibold text-gray-600 uppercase tracking-widest";
/** A small icon button; full-size on a touch screen. */
const iconButton = "p-1 rounded text-gray-500 transition-colors pointer-coarse:min-h-11 pointer-coarse:min-w-11 flex items-center justify-center shrink-0";
const fieldClass = "flex-1 min-w-0 bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-white outline-none focus:border-blue-500 transition-colors";

/** What one row is doing besides being a link: renamed in place, or asking before it goes. */
type RowMode = { path: string; kind: "rename" | "remove" } | null;

/**
 * The folders bookmarked in Files: open one, bookmark the folder shown, and rename or
 * remove one. Everything happens in place, with no dialog: on a phone this panel is a modal
 * drawer, and a dialog opened from it would sit behind it.
 */
export function BookmarksPanel({ currentPath, onOpen, editable = true }: {
  currentPath: string;
  /** Open a bookmarked folder; the Files page's own navigation when not given. */
  onOpen?: (path: string) => void;
  /** Offer adding, renaming and removing bookmarks; off for a folder browser, which only opens them. */
  editable?: boolean;
}) {
  const bookmarks      = useFileStore(s => s.fileBrowserConfig.bookmarks);
  // The list is saved whole, so none is added to one that has not been read.
  const loaded         = useFileStore(s => s.configLoaded);
  const navigateTo     = useFileStore(s => s.navigateTo);
  const open           = onOpen ?? ((path: string) => void navigateTo(path));
  const addBookmark    = useFileStore(s => s.addBookmark);
  const removeBookmark = useFileStore(s => s.removeBookmark);
  const renameBookmark = useFileStore(s => s.renameBookmark);

  const headingId = useId();
  const [adding,  setAdding]  = useState(false);
  const [newName, setNewName] = useState("");
  const [mode,    setMode]    = useState<RowMode>(null);
  const [draft,   setDraft]   = useState("");
  /**
   * Why the last change from here failed to save. Shown in the panel itself: on a phone
   * the panel is a modal drawer, and the app's toasts sit behind it, out of reach.
   */
  const [error,   setError]   = useState<string | null>(null);
  /**
   * Run a save, showing its failure here; a new one clears the last one's. A success
   * clears nothing: an earlier save answering late must not take a newer failure away.
   */
  const report = (save: Promise<string | null>) => {
    setError(null);
    void save.then((failure) => { if (failure) setError(failure); });
  };

  const addRef  = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  /** Where the keyboard focus goes once the row it was in has re-rendered or gone. */
  const [refocus, setRefocus] = useState<string | "add" | null>(null);
  useEffect(() => {
    if (refocus === null) return;
    const list = listRef.current;
    const row = refocus === "add" ? null
      : list?.querySelector<HTMLButtonElement>(`[data-bookmark="${CSS.escape(refocus)}"]`);
    // The add button is disabled while the folder shown is bookmarked: the first row, then.
    const target = row ?? (addRef.current?.disabled ? list?.querySelector<HTMLButtonElement>("[data-bookmark]") : addRef.current);
    target?.focus();
    setRefocus(null);
  }, [refocus]);

  // A form left open for one folder must not add another: it closes when the folder changes.
  useEffect(() => { setAdding(false); }, [currentPath]);

  const isBookmarked = bookmarks.some(b => b.path === currentPath);

  const startAdding = () => {
    setMode(null);
    setNewName(bookmarkLabel(currentPath));
    setAdding(true);
  };
  const commitAdd = () => {
    report(addBookmark(currentPath, newName));
    setAdding(false);
    setRefocus(currentPath);
  };
  const cancelAdd = () => { setAdding(false); setRefocus("add"); };

  const commitRename = (path: string) => {
    report(renameBookmark(path, draft));
    setMode(null);
    setRefocus(path);
  };
  const cancelRow = (path: string) => { setMode(null); setRefocus(path); };
  const commitRemove = (path: string) => {
    report(removeBookmark(path));
    setMode(null);
    setRefocus("add");
  };

  return (
    <section aria-labelledby={headingId} className={cardClass}>
      <div className="flex items-center justify-between">
        <h3 id={headingId} className={labelClass}>Bookmarks</h3>
        {editable && <button
          ref={addRef}
          type="button"
          onClick={startAdding}
          disabled={!loaded || !currentPath || isBookmarked || adding}
          title={isBookmarked ? "This folder is bookmarked" : "Bookmark this folder"}
          aria-label="Bookmark this folder"
          className={`${iconButton} -m-1 hover:text-gray-200 disabled:opacity-40 disabled:cursor-not-allowed`}
        >
          <BookmarkPlus size={13} aria-hidden="true" />
        </button>}
      </div>

      {error && (
        <div role="alert" className="flex items-start gap-1.5 rounded-lg bg-red-500/10 border border-red-500/20 px-2 py-1.5 text-xs text-red-300">
          <span className="flex-1 min-w-0 break-words">{error}</span>
          <button type="button" onClick={() => setError(null)} title="Dismiss" aria-label="Dismiss error"
            className={`${iconButton} -m-1 hover:text-white`}>
            <X size={11} aria-hidden="true" />
          </button>
        </div>
      )}

      {adding && (
        <form
          className="flex items-center gap-1"
          onSubmit={(e) => { e.preventDefault(); commitAdd(); }}
        >
          <input
            autoFocus
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancelAdd(); } }}
            placeholder="Bookmark name"
            aria-label={`Name for the bookmark to ${currentPath}`}
            spellCheck={false}
            className={fieldClass}
          />
          <button type="submit" title="Add bookmark" aria-label="Add bookmark"
            className={`${iconButton} text-green-400 hover:text-green-300 hover:bg-gray-800`}>
            <Check size={13} aria-hidden="true" />
          </button>
          <button type="button" onClick={cancelAdd} title="Cancel" aria-label="Cancel adding bookmark"
            className={`${iconButton} hover:text-white hover:bg-gray-800`}>
            <X size={13} aria-hidden="true" />
          </button>
        </form>
      )}

      {bookmarks.length === 0 && !adding && (
        <p className="text-xs text-gray-600">
          {!loaded
            ? "Bookmarks have not been read yet."
            : editable ? "No bookmarks yet. Bookmark the folder you are in with the button above." : "No bookmarks yet."}
        </p>
      )}

      {bookmarks.length > 0 && (
        <ul ref={listRef} className="space-y-0.5 -mx-2">
          {bookmarks.map((bm) => {
            const active = bm.path === currentPath;
            const rowMode = mode?.path === bm.path ? mode.kind : null;

            if (rowMode === "rename") {
              return (
                <li key={bm.path}>
                  <form className="flex items-center gap-1 px-2 py-1"
                    onSubmit={(e) => { e.preventDefault(); commitRename(bm.path); }}>
                    <input
                      autoFocus
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancelRow(bm.path); } }}
                      onFocus={(e) => e.currentTarget.select()}
                      aria-label={`New name for the bookmark ${bm.name}`}
                      spellCheck={false}
                      className={fieldClass}
                    />
                    <button type="submit" title="Save name" aria-label="Save name"
                      className={`${iconButton} text-green-400 hover:text-green-300 hover:bg-gray-800`}>
                      <Check size={13} aria-hidden="true" />
                    </button>
                    <button type="button" onClick={() => cancelRow(bm.path)} title="Cancel" aria-label="Cancel renaming"
                      className={`${iconButton} hover:text-white hover:bg-gray-800`}>
                      <X size={13} aria-hidden="true" />
                    </button>
                  </form>
                </li>
              );
            }

            if (rowMode === "remove") {
              return (
                <li key={bm.path}>
                  <div role="group" aria-label={`Remove the bookmark ${bm.name}?`}
                    className="flex flex-wrap items-center justify-end gap-1.5 px-2 py-1.5 rounded-lg bg-red-500/10 border border-red-500/20"
                    onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancelRow(bm.path); } }}>
                    <span className="basis-full min-w-0 truncate text-xs text-gray-300" title={bm.path}>
                      Remove “{bm.name}”?
                    </span>
                    <button type="button" autoFocus onClick={() => commitRemove(bm.path)}
                      className="px-2 py-0.5 rounded text-[11px] font-medium bg-red-600 hover:bg-red-700 text-white transition-colors pointer-coarse:min-h-11 shrink-0">
                      Remove
                    </button>
                    <button type="button" onClick={() => cancelRow(bm.path)}
                      className="px-2 py-0.5 rounded text-[11px] text-gray-400 hover:text-white hover:bg-gray-800 transition-colors pointer-coarse:min-h-11 shrink-0">
                      Cancel
                    </button>
                  </div>
                </li>
              );
            }

            return (
              <li key={bm.path} className="group flex items-center rounded-lg hover:bg-gray-800 focus-within:bg-gray-800 transition-colors">
                <button
                  type="button"
                  data-bookmark={bm.path}
                  onClick={() => open(bm.path)}
                  title={`Open ${bm.path}`}
                  aria-current={active ? "location" : undefined}
                  className="flex-1 min-w-0 flex items-center gap-1.5 px-2 py-1.5 text-left text-xs outline-none focus-visible:ring-1 focus-visible:ring-blue-500 rounded-lg pointer-coarse:min-h-11"
                >
                  <Bookmark size={12} aria-hidden="true"
                    className={`shrink-0 ${active ? "text-amber-400" : "text-gray-500"}`}
                    fill={active ? "currentColor" : "none"} />
                  <span className="min-w-0">
                    <span className={`block truncate font-medium ${active ? "text-amber-300" : "text-gray-300"}`}>{bm.name}</span>
                    <span className="block truncate text-[10px] text-gray-600 font-mono">{bm.path}</span>
                  </span>
                </button>
                {/* Shown on hover or focus; always on a touch screen, which has no hover. */}
                {editable && <div className="flex items-center pr-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 no-hover:opacity-100 transition-opacity">
                  <button type="button"
                    onClick={() => { setAdding(false); setDraft(bm.name); setMode({ path: bm.path, kind: "rename" }); }}
                    title="Rename bookmark" aria-label={`Rename bookmark ${bm.name}`}
                    className={`${iconButton} hover:text-gray-200`}>
                    <Pencil size={11} aria-hidden="true" />
                  </button>
                  <button type="button"
                    onClick={() => { setAdding(false); setMode({ path: bm.path, kind: "remove" }); }}
                    title="Remove bookmark" aria-label={`Remove bookmark ${bm.name}`}
                    className={`${iconButton} hover:text-red-400`}>
                    <Trash2 size={11} aria-hidden="true" />
                  </button>
                </div>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
