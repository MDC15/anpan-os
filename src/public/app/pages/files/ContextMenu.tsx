import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { placeAtPoint, placeSubmenu } from "../../lib/menu-placement";

/**
 * What an item does just before its action: hand the focus back to where it was before the
 * menu opened. Hovering moves the focus onto items, and a dialog the action opens remembers
 * what had the focus as the place to return to; a menu item, gone with the menu, would leave
 * it nowhere to go back to.
 */
const MenuActionContext = createContext<(() => void) | null>(null);

/** The buttons of an icon row that can take the focus. */
function rowButtons(row: HTMLElement): HTMLElement[] {
  return [...row.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].filter(el => !el.disabled);
}

/**
 * A menu's own stops for Up and Down, not those of a submenu inside it: each item, and an
 * icon row as one stop (Left and Right move inside it). A row with nothing enabled is skipped.
 */
function ownStops(menu: HTMLElement): HTMLElement[] {
  return [...menu.querySelectorAll<HTMLElement>(':scope > [role="menuitem"], :scope > [data-menu-row]')].filter(el =>
    el.hasAttribute("data-menu-row") ? rowButtons(el).length > 0 : !(el as HTMLButtonElement).disabled);
}

/** What takes the focus when a stop is reached: the item, or a row's first enabled button. */
function focusTarget(stop: HTMLElement): HTMLElement | undefined {
  return stop.hasAttribute("data-menu-row") ? rowButtons(stop)[0] : stop;
}

/** The first thing in a menu to focus. */
function firstStop(menu: HTMLElement): HTMLElement | undefined {
  const first = ownStops(menu)[0];
  return first && focusTarget(first);
}

/**
 * Up and Down move between a menu's own stops, wrapping; Home and End go to the ends. Shared
 * by the menu and its submenus, each handling only its own.
 *
 * @returns Whether the key was one of these.
 */
function moveFocus(menu: HTMLElement, key: string): boolean {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) return false;
  const stops = ownStops(menu);
  if (stops.length === 0) return true;
  const active = document.activeElement;
  const at = stops.findIndex(s => s === active || (active instanceof Node && s.contains(active)));
  const next = key === "Home" ? 0
    : key === "End" ? stops.length - 1
    : at < 0 ? (key === "ArrowUp" ? stops.length - 1 : 0)
    : (at + (key === "ArrowUp" ? -1 : 1) + stops.length) % stops.length;
  const stop = stops[next];
  if (stop) focusTarget(stop)?.focus({ preventScroll: false });
  return true;
}

interface ContextMenuProps {
  /** Where it was opened: the pointer, or under the row for the keyboard. */
  x: number;
  y: number;
  /** Opened from the keyboard: its first item takes the focus, as a native menu's does. */
  fromKeyboard?: boolean;
  label: string;
  onClose: () => void;
  children: ReactNode;
}

/**
 * Files' context menu: a screen-wide catcher behind it (a click or right-click anywhere else
 * closes it), the menu kept on screen at the pointer (see placeAtPoint), and the keyboard of
 * a menu: Up, Down, Home and End move between items, Escape or Tab closes it. Focus goes back
 * where it was when it closes, unless an action moved it on (a dialog it opened).
 */
export function ContextMenu({ x, y, fromKeyboard = false, label, onClose, children }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number; maxHeight: number } | null>(null);

  // Measured before paint, so it never shows at the wrong place first.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const { width, height } = menu.getBoundingClientRect();
    setPlace(placeAtPoint({ x, y }, { width, height }, { width: window.innerWidth, height: window.innerHeight }));
  }, [x, y]);

  /** What had the focus when the menu opened. */
  const openerRef = useRef<HTMLElement | null>(null);

  // The opener, taken when the menu opens and given the focus back when it closes, unless an
  // action moved it on (a dialog it opened).
  useEffect(() => {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const menu = menuRef.current;
    return () => {
      const opener = openerRef.current;
      const active = document.activeElement;
      if (opener?.isConnected && (!active || active === document.body || menu?.contains(active))) opener.focus({ preventScroll: true });
    };
  }, []);

  // The first focus waits for the menu to be placed: hidden until then, it cannot take it.
  // From the keyboard its first item, from the pointer the menu itself (for its keys).
  const focused = useRef(false);
  useEffect(() => {
    if (!place || focused.current) return;
    focused.current = true;
    const menu = menuRef.current;
    if (fromKeyboard && menu) firstStop(menu)?.focus({ preventScroll: true });
    else menu?.focus({ preventScroll: true });
  }, [place, fromKeyboard]);

  /** Before an action: the focus goes back to the opener, or leaves the menu when there was none. */
  const beforeAction = () => {
    const opener = openerRef.current;
    if (opener?.isConnected && opener !== document.body) opener.focus({ preventScroll: true });
    else if (document.activeElement instanceof HTMLElement && menuRef.current?.contains(document.activeElement)) document.activeElement.blur();
  };

  return (
    <>
      <div
        className="fixed inset-0 z-90"
        onClick={onClose}
        onContextMenu={(e) => { e.preventDefault(); onClose(); }}
      />
      <div
        ref={menuRef}
        role="menu"
        aria-label={label}
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); onClose(); return; }
          if (moveFocus(e.currentTarget, e.key)) e.preventDefault();
        }}
        // A right-click inside the menu is no request for the browser's own menu.
        onContextMenu={(e) => e.preventDefault()}
        className="fixed z-91 min-w-42 bg-gray-800 border border-gray-700 rounded-lg shadow-2xl py-1 overflow-y-auto outline-none"
        // Hidden until measured, then placed; a file's menu taller than a phone's screen scrolls.
        style={place ? { left: place.left, top: place.top, maxHeight: place.maxHeight } : { left: 0, top: 0, visibility: "hidden" }}
      >
        <MenuActionContext.Provider value={beforeAction}>
          {children}
        </MenuActionContext.Provider>
      </div>
    </>
  );
}

interface CtxItemProps {
  label:   string;
  icon?:   ReactNode;
  onClick: () => void;
  danger?: boolean;
}

export function CtxItem({ label, icon, onClick, danger = false }: CtxItemProps) {
  const beforeAction = useContext(MenuActionContext);
  return (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      onMouseDown={(e) => e.preventDefault()}
      // Hover follows focus, so the keyboard picks up where the pointer is.
      onPointerMove={(e) => { if (e.pointerType === "mouse" && document.activeElement !== e.currentTarget) e.currentTarget.focus({ preventScroll: true }); }}
      onClick={() => { beforeAction?.(); onClick(); }}
      className={`w-full text-left px-3 py-1.5 pointer-coarse:min-h-11 text-sm hover:bg-gray-700 focus:bg-gray-700 outline-none transition-colors flex items-center gap-2.5 ${
        danger ? "text-red-400 hover:text-red-300" : "text-gray-200"
      }`}
    >
      {icon && (
        <span aria-hidden="true" className={`shrink-0 ${danger ? "text-red-400" : "text-gray-400"}`}>
          {icon}
        </span>
      )}
      {label}
    </button>
  );
}

/**
 * The row of icon buttons at the top of the menu: one stop for Up and Down, Left and Right
 * moving between its buttons (wrapping).
 */
export function CtxIconRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div
      role="group"
      aria-label={label}
      data-menu-row
      onKeyDown={(e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        const buttons = rowButtons(e.currentTarget);
        const at = buttons.indexOf(document.activeElement as HTMLElement);
        if (at < 0) return;
        e.preventDefault();
        e.stopPropagation();
        buttons[(at + (e.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length]?.focus({ preventScroll: true });
      }}
      className="flex items-center justify-between gap-1 px-1.5 pb-1"
    >
      {children}
    </div>
  );
}

/** A button of the icon row: its label is its accessible name and tooltip, or why it is off. */
export function CtxIconButton({ label, icon, onClick, disabled = false, reason, danger = false }: {
  label: string; icon: ReactNode; onClick: () => void; disabled?: boolean; reason?: string; danger?: boolean;
}) {
  const beforeAction = useContext(MenuActionContext);
  return (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      aria-label={label}
      title={disabled && reason ? `${label}: ${reason}` : label}
      disabled={disabled}
      onMouseDown={(e) => e.preventDefault()}
      onPointerMove={(e) => { if (e.pointerType === "mouse" && !disabled && document.activeElement !== e.currentTarget) e.currentTarget.focus({ preventScroll: true }); }}
      onClick={() => { beforeAction?.(); onClick(); }}
      className={`flex items-center justify-center w-8 h-8 pointer-coarse:w-11 pointer-coarse:h-11 rounded-md outline-none transition-colors hover:bg-gray-700 focus:bg-gray-700 disabled:opacity-30 disabled:hover:bg-transparent disabled:cursor-not-allowed ${
        danger ? "text-red-400 hover:text-red-300" : "text-gray-300 hover:text-white"
      }`}
    >
      <span aria-hidden="true">{icon}</span>
    </button>
  );
}

export function CtxSep() {
  // A native separator, skipped by the arrow keys and kept out of the count of items.
  return <hr aria-hidden="true" className="my-1 border-gray-700" />;
}

/** How long the pointer rests on a submenu's item before it opens, so crossing it does not flash it. */
const HOVER_OPEN_MS = 150;
/** How long the pointer may be off both the item and its submenu before it closes. */
const HOVER_CLOSE_MS = 300;

/**
 * An item that opens a submenu. It opens when the pointer rests on it, on a click or tap
 * (which also closes it again), and from the keyboard with Right, Enter or Space, which also
 * focus its first item. Left or Escape inside closes it alone and goes back to its item.
 * It opens beside its item, on the left near the window's right edge (see placeSubmenu).
 */
export function CtxSubmenu({ label, icon, children }: { label: string; icon?: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [enter, setEnter] = useState(false);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const menuId = useId();

  useEffect(() => () => clearTimeout(timer.current), []);

  useLayoutEffect(() => {
    if (!open) { setPlace(null); return; }
    const item = triggerRef.current?.getBoundingClientRect();
    const menu = menuRef.current?.getBoundingClientRect();
    if (!item || !menu) return;
    setPlace(placeSubmenu(item, { width: menu.width, height: menu.height }, { width: window.innerWidth, height: window.innerHeight }));
  }, [open]);

  // Opened from the keyboard: its first item takes the focus once it is placed (and visible).
  useEffect(() => {
    if (!open || !enter || !place || !menuRef.current) return;
    firstStop(menuRef.current)?.focus({ preventScroll: true });
    setEnter(false);
  }, [open, enter, place]);

  const later = (fn: () => void, ms: number) => { clearTimeout(timer.current); timer.current = setTimeout(fn, ms); };
  const close = (refocus: boolean) => {
    clearTimeout(timer.current);
    setOpen(false);
    if (refocus) triggerRef.current?.focus({ preventScroll: true });
  };
  const hoverable = (e: React.PointerEvent) => e.pointerType === "mouse";
  /**
   * Close it once the pointer or the focus has been away long enough. Should the focus be in
   * it by then (the pointer left an item it had focused), it goes back to the item that
   * opened it: removed with the submenu, it would fall to the page, out of the menu's keys.
   * Focus elsewhere in the menu (another item) is left where it is.
   */
  const closeLater = () => later(() => {
    if (menuRef.current?.contains(document.activeElement)) triggerRef.current?.focus({ preventScroll: true });
    setOpen(false);
  }, HOVER_CLOSE_MS);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="menuitem"
        tabIndex={-1}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => { clearTimeout(timer.current); setOpen(o => !o); }}
        onPointerEnter={(e) => { if (hoverable(e)) later(() => setOpen(true), HOVER_OPEN_MS); }}
        onPointerMove={(e) => { if (hoverable(e) && document.activeElement !== e.currentTarget) e.currentTarget.focus({ preventScroll: true }); }}
        onPointerLeave={(e) => { if (hoverable(e)) closeLater(); }}
        onKeyDown={(e) => {
          if (e.key === "ArrowRight" || e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            // A close the pointer set off on its way out must not undo this opening.
            clearTimeout(timer.current);
            setEnter(true);
            setOpen(true);
          }
        }}
        // Its focus moving to another item of the parent menu closes it.
        onBlur={(e) => { if (!(e.relatedTarget instanceof Node && menuRef.current?.contains(e.relatedTarget))) closeLater(); }}
        className={`w-full text-left px-3 py-1.5 pointer-coarse:min-h-11 text-sm text-gray-200 hover:bg-gray-700 focus:bg-gray-700 outline-none transition-colors flex items-center gap-2.5 ${open ? "bg-gray-700" : ""}`}
      >
        {icon && <span aria-hidden="true" className="shrink-0 text-gray-400">{icon}</span>}
        <span className="flex-1">{label}</span>
        <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-gray-500" />
      </button>
      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={label}
          onPointerEnter={(e) => { if (hoverable(e)) clearTimeout(timer.current); }}
          onPointerLeave={(e) => { if (hoverable(e)) closeLater(); }}
          onBlur={(e) => {
            const next = e.relatedTarget;
            if (next instanceof Node && (menuRef.current?.contains(next) || next === triggerRef.current)) return;
            closeLater();
          }}
          onKeyDown={(e) => {
            // Handled here, so the parent menu neither moves nor closes with these.
            if (e.key === "ArrowLeft" || e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(true); return; }
            if (e.key === "Tab") return;   // the parent menu closes everything
            if (moveFocus(e.currentTarget, e.key)) { e.preventDefault(); e.stopPropagation(); }
          }}
          className="fixed z-92 min-w-48 bg-gray-800 border border-gray-700 rounded-lg shadow-2xl py-1 outline-none"
          style={place ? { left: place.left, top: place.top } : { left: 0, top: 0, visibility: "hidden" }}
        >
          {children}
        </div>
      )}
    </>
  );
}
