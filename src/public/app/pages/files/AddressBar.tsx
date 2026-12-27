import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, ChevronsLeft, Pencil, X } from "lucide-react";
import { AnchoredMenu } from "../../components/AnchoredMenu";
import { isTextEntry, overlayOpen } from "../../lib/keyboard";
import { firstVisibleCrumb, pathCrumbs, submittedPath, type Crumb } from "./breadcrumbs";

interface AddressBarProps {
  /** The folder on screen. */
  currentPath: string;
  /** The file manager's root: folders above it are shown but cannot be opened. */
  root: string;
  /** Open a folder; resolves to whether it opened (false: the error dialog is showing). */
  onNavigate: (path: string) => Promise<boolean>;
  /** The "Cannot open path" error on screen, if any: the bar stays in edit mode behind it. */
  navError: string;
  /**
   * The error as it stands right now, read after a path has been opened: the prop above is
   * only as fresh as the last render.
   */
  readNavError: () => string;
  /** Something else owns the keyboard (a menu or popover is open): Ctrl+L is left alone. */
  shortcutBlocked: boolean;
  /**
   * For a bar inside a dialog: Ctrl+L is its own only while the focus is within this element.
   * Without it, the bar is the page's, and leaves Ctrl+L alone while any dialog is open.
   */
  scope?: React.RefObject<HTMLElement | null>;
}

const SEPARATOR = <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-gray-600" />;

/**
 * The Files address bar, the way Explorer's and Nautilus' work: the path as breadcrumbs,
 * each folder a button that opens it, and an edit mode with the path as text.
 *
 * Edit mode is entered by clicking the empty part of the bar, its pencil button, or Ctrl+L;
 * the whole path is then selected. Enter opens the typed path and goes back to breadcrumbs;
 * Escape or clicking away goes back unchanged. A path that fails to open keeps edit mode
 * and the text, behind the error dialog, so it can be corrected.
 *
 * A path too long for the bar collapses from the start into a « button whose menu lists
 * the hidden folders, nearest first; the current folder always stays in view.
 */
export function AddressBar({ currentPath, root, onNavigate, navError, readNavError, shortcutBlocked, scope }: AddressBarProps) {
  const crumbs = useMemo(() => pathCrumbs(currentPath, root), [currentPath, root]);

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(currentPath);
  const [menuOpen, setMenuOpen] = useState(false);
  const [first, setFirst] = useState(0);

  const inputRef    = useRef<HTMLInputElement>(null);
  const editBtnRef  = useRef<HTMLButtonElement>(null);
  const listRef     = useRef<HTMLOListElement>(null);
  const measureRef  = useRef<HTMLOListElement>(null);
  const overflowRef = useRef<HTMLButtonElement>(null);
  // A submit is waiting on the server: the blur the error dialog causes must not end editing.
  const formRef = useRef<HTMLFormElement>(null);
  /** What is in the field now, for a submission that finishes after more was typed. */
  const draftRef = useRef(draft);
  draftRef.current = draft;
  /** Paths being opened right now: a second Enter can start another before the first answers. */
  const pendingRef = useRef(0);
  /** The newest submission; only it may close the field, as an older answer is about a path no longer asked for. */
  const submission = useRef(0);
  const navErrorRef = useRef(navError);
  navErrorRef.current = navError;

  // Read by startEditing, which is stable so the window listener below is set up once.
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const currentPathRef = useRef(currentPath);
  currentPathRef.current = currentPath;

  /** Which editing session this is: one more each time the text field is opened anew. */
  const session = useRef(0);

  const startEditing = useCallback(() => {
    setMenuOpen(false);
    // Already editing (Ctrl+L again): select all again, as a browser's address bar does.
    if (editingRef.current) { inputRef.current?.select(); return; }
    // Entering anew starts from the folder on screen.
    session.current++;
    setDraft(currentPathRef.current);
    setEditing(true);
  }, []);

  // Focused with the whole path selected, so typing replaces it and arrows edit it.
  useEffect(() => {
    if (!editing) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [editing]);

  /** Back to breadcrumbs; from the keyboard, focus goes to the pencil rather than the body. */
  const stopEditing = (refocus: boolean) => {
    setEditing(false);
    if (refocus) requestAnimationFrame(() => editBtnRef.current?.focus());
  };

  const submit = async () => {
    const mine = session.current;
    const ticket = ++submission.current;
    const submitted = draft;
    pendingRef.current++;
    let opened: boolean;
    try {
      opened = await onNavigate(submittedPath(draft, currentPathRef.current));
    } finally {
      pendingRef.current--;
    }
    // Escape, then the field opened again and another path typed, while this was still
    // opening: that field is a new one, and this answer is not about it. Nor is it the answer
    // of an earlier Enter, once a later one is out: the store reports the earlier path as
    // overtaken, which is no error, and would close the field before the later one fails.
    // Nor, if more was typed meanwhile and the field is still in use, may it throw that away.
    // Left alone since (clicked away, while the blur was ignored for the pending path), it is
    // done with, and closes whatever it holds.
    const inUse = formRef.current?.contains(document.activeElement) ?? false;
    if (mine === session.current && opened && ticket === submission.current && (draftRef.current === submitted || !inUse)) {
      stopEditing(document.activeElement === inputRef.current);
    } else if (pendingRef.current === 0 && !inUse && !readNavError()) {
      // The last of the paths asked for has answered, with focus gone from the field (the blur
      // was ignored while they were out, and an answer that was overtaken closes nothing
      // itself): the field is done with, unless the newest path failed and its text is kept.
      stopEditing(false);
    }
  };

  // Ctrl+L, the address-bar shortcut of browsers, Explorer and Nautilus. Not taken from a
  // text field (it is its own there, except in this bar), a dialog, or an open menu.
  const blockedRef = useRef(shortcutBlocked);
  blockedRef.current = shortcutBlocked;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey || e.shiftKey || e.metaKey || e.key.toLowerCase() !== "l") return;
      if (e.defaultPrevented || blockedRef.current) return;
      if (e.target !== inputRef.current && isTextEntry(e.target)) return;
      if (scope) {
        // In a dialog: only with the focus in it, and no menu open over it.
        if (!(e.target instanceof Node && scope.current?.contains(e.target))) return;
        if (document.querySelector('[role="menu"]')) return;
      } else if (overlayOpen()) {
        return;
      }
      e.preventDefault();
      startEditing();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [startEditing, scope]);

  // How many leading crumbs fit: measured from an invisible copy of every crumb, against the
  // width the list has. Measured again when the bar is resized and when fonts change widths.
  useLayoutEffect(() => {
    if (editing) return;
    const list = listRef.current, measure = measureRef.current;
    if (!list || !measure) return;
    const fit = () => {
      const [overflow, ...items] = [...measure.children].map(el => el.getBoundingClientRect().width);
      setFirst(firstVisibleCrumb(items, list.clientWidth, overflow ?? 0));
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(list);
    observer.observe(measure);
    return () => observer.disconnect();
  }, [crumbs, editing]);

  // A menu opened for one path must not list another's folders.
  useEffect(() => { setMenuOpen(false); }, [currentPath]);

  const barClass =
    "flex-1 min-w-0 basis-48 flex items-center h-8 pointer-coarse:h-11.5 bg-gray-900 border border-gray-700 rounded-lg text-sm transition-colors";

  if (editing) {
    return (
      <form
        ref={formRef}
        className={`${barClass} focus-within:border-blue-500`}
        onSubmit={(e) => { e.preventDefault(); void submit(); }}
        // Escape from either control (the field, or the X after it).
        // Kept from the window, where a dialog around this bar would take it as its own Escape.
        onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); stopEditing(true); } }}
        // Focus leaving the form (the field, or the X after it) ends the editing; moving
        // between the two (Tab from the field to the X) does not. Kept while a path is being
        // opened, while its error is up (the dialog took focus, and gives it back), and while
        // the whole window is in the background.
        onBlur={(e) => {
          const next = e.relatedTarget;
          if (next instanceof Node && e.currentTarget.contains(next)) return;
          if (pendingRef.current > 0 || navErrorRef.current || !document.hasFocus()) return;
          stopEditing(false);
        }}
      >
        <input
          ref={inputRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          enterKeyHint="go"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          className="flex-1 min-w-0 h-full bg-transparent px-3 text-gray-200 font-mono outline-none"
          placeholder="/path/to/directory"
          aria-label="Path"
        />
        {/* A way out that can be seen: Escape needs a keyboard, and tapping elsewhere does not
            take focus from a text field on an iPhone. Pressing it must not move focus first
            (the field losing it would end the editing before the click lands). */}
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => stopEditing(true)}
          aria-label="Back to the folder links"
          title="Back (Esc)"
          className="shrink-0 flex items-center justify-center w-7 h-6 pointer-coarse:w-11 pointer-coarse:h-11 mr-0.5 rounded text-gray-400 hover:text-white hover:bg-gray-800 transition-colors focus-visible:outline-2 focus-visible:outline-amber-500"
        >
          <X size={14} aria-hidden="true" />
        </button>
      </form>
    );
  }

  // Clamped: for the moment between a new, shorter path and its measuring, the old count
  // could otherwise hide the current folder too.
  const start  = Math.min(first, crumbs.length - 1);
  const hidden = crumbs.slice(0, start);
  const shown  = crumbs.slice(start);

  return (
    <div
      className={`${barClass} relative overflow-hidden`}
      // The empty part of the bar (and the current folder's name) switch to editing, as in
      // Explorer; the folder buttons and the pencil do their own thing.
      // A click on the folder menu's backdrop (which closes it) bubbles up here through its
      // portal: it is no click on the bar.
      onClick={(e) => { if (!menuOpen && !(e.target instanceof Element && e.target.closest("button"))) startEditing(); }}
    >
      <nav aria-label="Breadcrumb" className="flex-1 min-w-0 h-full flex px-1">
        <ol ref={listRef} className="flex-1 min-w-0 flex items-center overflow-hidden cursor-text">
          {hidden.length > 0 && (
            <li className="flex items-center shrink-0">
              <button
                ref={overflowRef}
                type="button"
                onClick={() => setMenuOpen(o => !o)}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                aria-label={`${hidden.length} more folder${hidden.length === 1 ? "" : "s"} above`}
                title="Folders above"
                className="flex items-center justify-center px-1 h-6 pointer-coarse:h-11 pointer-coarse:min-w-11 rounded text-gray-400 hover:text-white hover:bg-gray-800 transition-colors cursor-pointer"
              >
                <ChevronsLeft size={14} aria-hidden="true" />
              </button>
            </li>
          )}
          {shown.map((crumb, i) => (
            <CrumbItem key={crumb.path} crumb={crumb} separated={hidden.length > 0 || i > 0} onOpen={p => void onNavigate(p)} />
          ))}
        </ol>
      </nav>

      <button
        ref={editBtnRef}
        type="button"
        onClick={startEditing}
        aria-label="Edit path"
        title="Edit path (Ctrl+L)"
        className="shrink-0 flex items-center justify-center w-7 h-full pointer-coarse:w-11 text-gray-500 hover:text-white transition-colors cursor-pointer"
      >
        <Pencil size={13} aria-hidden="true" />
      </button>

      {/* Every crumb at full width, invisible: what decides how many fit. Visibility hidden
          keeps these out of the tab order and the accessibility tree. */}
      <ol ref={measureRef} aria-hidden="true" className="absolute left-0 top-0 invisible pointer-events-none flex items-center whitespace-nowrap">
        <li className="flex items-center"><span className="flex items-center px-1 pointer-coarse:min-w-11"><ChevronsLeft size={14} /></span></li>
        {crumbs.map((crumb, i) => (
          <CrumbItem key={crumb.path} crumb={crumb} separated={i > 0} measuring />
        ))}
      </ol>

      {menuOpen && hidden.length > 0 && (
        <AnchoredMenu anchor={overflowRef} onClose={() => setMenuOpen(false)} label="Folders above" className="w-64">
          {/* Nearest first, as Explorer lists them. */}
          {[...hidden].reverse().map(crumb => (
            <button
              key={crumb.path}
              type="button"
              disabled={!crumb.navigable}
              title={crumb.navigable ? crumb.path : "Outside the file manager's root"}
              onClick={() => { setMenuOpen(false); void onNavigate(crumb.path); }}
              className="w-full text-left px-3 py-1.5 pointer-coarse:min-h-11 rounded-lg text-gray-200 hover:bg-gray-700 focus:bg-gray-700 outline-none truncate disabled:text-gray-500 disabled:hover:bg-transparent"
            >
              {crumb.name}
            </button>
          ))}
        </AnchoredMenu>
      )}
    </div>
  );
}

/**
 * One breadcrumb, its separator before it. A folder that can be opened is a button; the
 * current folder (`aria-current="page"`) and folders above the root are plain text.
 * `measuring` renders the same box without anything interactive, for the invisible copy.
 */
function CrumbItem({ crumb, separated, onOpen, measuring = false }: {
  crumb: Crumb; separated: boolean; onOpen?: (path: string) => void; measuring?: boolean;
}) {
  const box = "px-1.5 h-6 pointer-coarse:h-11 flex items-center rounded whitespace-nowrap";
  // The current folder may shrink and truncate: it alone can be wider than the bar.
  const liClass = `flex items-center ${crumb.current && !measuring ? "min-w-0" : "shrink-0"}`;
  let label;
  if (crumb.navigable && !measuring) {
    label = (
      <button
        type="button"
        onClick={() => onOpen?.(crumb.path)}
        title={crumb.path}
        className={`${box} text-gray-300 hover:text-white hover:bg-gray-800 transition-colors cursor-pointer`}
      >
        {crumb.name}
      </button>
    );
  } else if (crumb.current && !measuring) {
    label = <span aria-current="page" title={crumb.path} className={`${box} min-w-0 text-white font-medium`}><span className="truncate">{crumb.name}</span></span>;
  } else {
    label = (
      <span
        title={measuring ? undefined : "Outside the file manager's root"}
        className={`${box} ${crumb.current ? "font-medium" : ""} ${measuring ? "" : "text-gray-600"}`}
      >
        {crumb.name}
      </span>
    );
  }
  return (
    <li className={liClass}>
      {separated && SEPARATOR}
      {label}
    </li>
  );
}
