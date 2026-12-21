import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { EDGE, placeMenu } from "../lib/menu-placement";

/** What counts as a menu action that can take focus. */
const ACTION = 'button:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

interface AnchoredMenuProps {
  /** The button that opened the menu; the menu is placed against it. */
  anchor: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  /** The menu's accessible name, e.g. the label of the button that opened it. */
  label?: string;
  /** Width and any other classes for the menu panel. */
  className?: string;
  children: React.ReactNode;
}

/**
 * A dropdown menu rendered into `document.body` and positioned against its trigger.
 *
 * Rendered inside the tile instead, it was clipped by the scrolling grid around it, so a menu
 * wider than its tile lost its left part under the sidebar. In the body, no ancestor's
 * overflow or transform can clip it. See `placeMenu` for where it goes. Clicking outside and
 * Escape close it; scrolling and resizing move it with its button.
 *
 * Out of the tile, the menu is no longer next to its trigger in tab order, so focus is moved
 * into it on open and handed back to the trigger on close.
 */
export function AnchoredMenu({ anchor, onClose, label, className = "", children }: AnchoredMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  // Measure before paint, so the menu never shows at the wrong place first.
  useLayoutEffect(() => {
    const place = () => {
      const a = anchor.current?.getBoundingClientRect();
      const m = menuRef.current?.getBoundingClientRect();
      if (!a || !m) return;
      setPos(placeMenu(a, m, { width: window.innerWidth, height: window.innerHeight }));
    };
    place();
    // Capture, so scrolling any container — not just the window — keeps the menu on its button.
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [anchor]);

  // Focus the first action, or the checked one of a set of choices, once the menu is
  // visible: a hidden element cannot take focus.
  const placed = pos !== null;
  useEffect(() => {
    if (!placed) return;
    const menu = menuRef.current;
    (menu?.querySelector<HTMLElement>('[aria-checked="true"]') ?? menu?.querySelector<HTMLElement>(ACTION))
      ?.focus({ preventScroll: true });
  }, [placed]);

  // Hand focus back to the trigger — unless something else took it, such as the dialog an
  // action opened. A focused element that is removed leaves focus on the body.
  useEffect(() => {
    const trigger = anchor.current;
    const menu = menuRef.current;
    return () => {
      const active = document.activeElement;
      if (!active || active === document.body || menu?.contains(active)) trigger?.focus({ preventScroll: true });
    };
  }, [anchor]);

  // Every action is a menu item. Set here rather than by each caller, so no menu forgets one.
  useEffect(() => {
    menuRef.current?.querySelectorAll<HTMLElement>(ACTION).forEach(el => {
      if (!el.hasAttribute("role")) el.setAttribute("role", "menuitem");
    });
  });

  // Up and Down move between items, wrapping; Home and End jump to the ends. Tab still
  // leaves the menu, which then closes (see onBlur below).
  const onMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    const items = [...(menuRef.current?.querySelectorAll<HTMLElement>(ACTION) ?? [])];
    if (items.length === 0) return;
    e.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next =
      e.key === "Home" ? 0
      : e.key === "End" ? items.length - 1
      : at === -1 ? (e.key === "ArrowUp" ? items.length - 1 : 0)
      : (at + (e.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
    // The page must not jump, but a menu taller than the screen scrolls inside itself, and
    // the focused action has to be visible there.
    items[next]?.focus({ preventScroll: true });
    items[next]?.scrollIntoView({ block: "nearest" });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return createPortal(
    <>
      <div className="fixed inset-0 z-40" onClick={onClose} />
      <div
        ref={menuRef}
        role="menu"
        aria-label={label}
        onKeyDown={onMenuKeyDown}
        // Tab past the last action would reach the page behind the backdrop with the menu still
        // open. Only a blur with a destination closes it: Safari does not focus a clicked button,
        // so clicking an action blurs to nothing, and closing then would swallow the click.
        onBlur={(e) => {
          const next = e.relatedTarget;
          if (next instanceof Node && !e.currentTarget.contains(next)) onClose();
        }}
        className={`fixed z-41 overflow-y-auto bg-gray-800 border border-gray-700 rounded-xl shadow-2xl p-1 text-sm ${className}`}
        style={{
          left: pos?.left ?? 0,
          top: pos?.top ?? 0,
          maxHeight: `calc(100vh - ${EDGE * 2}px)`,
          maxWidth: `calc(100vw - ${EDGE * 2}px)`,
          visibility: pos ? "visible" : "hidden",
        }}
      >
        {children}
      </div>
    </>,
    document.body,
  );
}
