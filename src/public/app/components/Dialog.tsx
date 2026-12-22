import React, { useEffect, useId, useRef } from "react";

interface DialogProps {
  open: boolean;
  title: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  /** Rendered between scrollable body and footer — always visible, not scrolled. */
  notification?: React.ReactNode;
  onClose: () => void;
  /** "md" (default, max-w-lg) | "lg" (max-w-3xl) | "xl" (max-w-5xl) | "2xl" (max-w-7xl) */
  size?: "md" | "lg" | "xl" | "2xl";
  /** Optional minimum height for the dialog panel, e.g. "600px" */
  minHeight?: string;
  /**
   * "auto" (default): as tall as the content, up to 90% of the viewport.
   * "fill": always 90% of the viewport, with the body a flex column, so a child given
   * `flex-1 min-h-0` takes the height left over and scrolls inside it (a long list or a
   * job log) rather than the whole body scrolling.
   */
  height?: "auto" | "fill";
  /**
   * When true, clicking the backdrop does not close the dialog. Set it on every dialog with a
   * form or anything typed or chosen in it: a click that misses the panel loses all of that.
   */
  disableBackdropClose?: boolean;
  /**
   * Keep the keyboard focus inside: Tab and Shift+Tab wrap at its ends, and focus that lands
   * behind it is brought back. For a dialog that never opens a second one beside itself,
   * where two of these would fight over the focus.
   */
  trapFocus?: boolean;
  /**
   * On a phone (below `sm`), cover the whole screen, edge to edge, rather than float with a
   * margin: for content that needs every pixel, such as a preview of a whole screen.
   */
  fullScreenOnPhone?: boolean;
}

/** What Tab can reach inside an element. */
const TABBABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** The panel edge to edge on a phone; the variants win over the sizes above. */
const PHONE_FULL_SCREEN = "max-sm:max-w-none max-sm:h-dvh max-sm:max-h-dvh max-sm:rounded-none max-sm:border-0";

/** Open dialogs, oldest first: the last is the one Escape closes. */
const openDialogs: symbol[] = [];

/**
 * Whether any dialog is open. A surface with its own Escape (the expanded Music Player) leaves
 * the key to the dialog then, as a dialog opened from inside it sits on top of it.
 */
export function anyDialogOpen(): boolean {
  return openDialogs.length > 0;
}

const SIZE_CLASS: Record<NonNullable<DialogProps["size"]>, string> = {
  md:  "max-w-lg",
  lg:  "max-w-3xl",
  xl:  "max-w-5xl",
  "2xl": "max-w-7xl",
};

export function Dialog({ open, title, children, footer, notification, onClose, size = "md", minHeight, height = "auto", disableBackdropClose = false, trapFocus = false, fullScreenOnPhone = false }: DialogProps) {
  const titleId = useId();
  // Whether the current press started on the backdrop itself. A click is dispatched to the
  // nearest common ancestor of press and release, so selecting text in a field and letting
  // go outside the panel used to "click" the backdrop and close the dialog, input and all.
  const pressedOnBackdrop = useRef(false);
  const panelRef = useRef<HTMLDivElement>(null);

  // Focus moves into the dialog when it opens and back to whatever opened it when it closes.
  // Not a focus trap, and so no aria-modal: several dialogs here open a second one beside
  // themselves, and two traps would fight. Converting to a native <dialog> would provide
  // both; that is a change to every dialog in the app, so it is left for its own PR.
  // Read during render, on the render that opens the dialog: by the time any effect runs, a
  // child with autoFocus (BookmarkDialog's title field, say) has already taken focus, and the
  // field would be remembered instead of the button that opened the dialog. Only a read of
  // the DOM, and a repeated render keeps the first value, so it is safe to do here.
  const openerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  if (open && !wasOpenRef.current) {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  wasOpenRef.current = open;

  useEffect(() => {
    if (!open) return;
    const opener = openerRef.current;
    const panel = panelRef.current;
    // A child with autoFocus has already taken focus by now; only fill the gap if none did.
    if (panel && !panel.contains(document.activeElement)) {
      panel.focus({ preventScroll: true });
    }
    return () => {
      const active = document.activeElement;
      const lost = !active || active === document.body || panel?.contains(active);
      if (opener?.isConnected && lost) opener.focus({ preventScroll: true });
    };
  }, [open]);
  useEffect(() => {
    if (!open || !trapFocus) return;
    // Focus that reaches the page behind (a script focusing a field there, say) comes back.
    const onFocusIn = (e: FocusEvent) => {
      const panel = panelRef.current;
      if (panel && e.target instanceof Node && !panel.contains(e.target)) panel.focus({ preventScroll: true });
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, [open, trapFocus]);

  /** Tab past the last control goes to the first, and Shift+Tab before the first to the last. */
  const wrapTab = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!trapFocus || e.key !== "Tab" || !panelRef.current) return;
    const tabbable = [...panelRef.current.querySelectorAll<HTMLElement>(TABBABLE)].filter(el => el.getClientRects().length > 0);
    const first = tabbable[0], last = tabbable[tabbable.length - 1];
    if (!first || !last) { e.preventDefault(); return; }
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === panelRef.current)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
  };

  // Escape closes the newest open dialog only. Every dialog listens on the window, so with one
  // opened over another (a tag editor over the file preview, a folder picker over that) a
  // single press used to close the whole pile, and whatever was typed in the one beneath.
  // The stack is joined on opening alone; onClose is read through a ref, as it is a new
  // function on most renders and re-joining on each would reorder the stack.
  const onCloseRef = useRef(onClose);
  useEffect(() => { onCloseRef.current = onClose; }, [onClose]);
  useEffect(() => {
    if (!open) return;
    const token = Symbol("dialog");
    openDialogs.push(token);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && openDialogs[openDialogs.length - 1] === token) onCloseRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      openDialogs.splice(openDialogs.indexOf(token), 1);
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      className={`fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 ${fullScreenOnPhone ? "max-sm:p-0" : ""}`}
      onPointerDown={(e) => { pressedOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={(e) => {
        // Both the press and the release must land on the backdrop.
        const fromBackdrop = pressedOnBackdrop.current;
        pressedOnBackdrop.current = false;
        if (!disableBackdropClose && fromBackdrop && e.target === e.currentTarget) onClose();
      }}
    >
      {/* min-w-0: a flex item is otherwise at least as wide as its widest line, and a long
          unbroken one (a command in a <pre>) would push the panel, and its ✕, past the
          edge of a phone screen. The <pre> scrolls sideways instead. */}
      <div
        ref={panelRef}
        role="dialog"
        aria-labelledby={titleId}
        aria-modal={trapFocus || undefined}
        onKeyDown={wrapTab}
        tabIndex={-1}
        className={`w-full min-w-0 ${SIZE_CLASS[size]} bg-gray-900 border border-gray-700 rounded-xl shadow-2xl flex flex-col ${height === "fill" ? "h-[90dvh] max-h-[90dvh]" : "max-h-[90vh]"} ${fullScreenOnPhone ? PHONE_FULL_SCREEN : ""} outline-none`}
        style={minHeight ? { minHeight } : undefined}
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-800">
          <h2 id={titleId} className="text-base font-semibold text-white">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            className="min-h-6 min-w-6 pointer-coarse:min-h-11 pointer-coarse:min-w-11 flex items-center justify-center text-gray-400 hover:text-white transition-colors text-xl leading-none"
            aria-label="Close"
          >
            ✕
          </button>
        </div>

        {/* min-h-0 lets the body shrink below its content inside the fixed "fill" height;
            a body too short for its child's minimum still scrolls as a whole. */}
        <div className={`px-5 py-4 overflow-y-auto flex-1 ${height === "fill" ? "min-h-0 flex flex-col" : ""}`}>
          {children}
        </div>

        {notification && (
          <div className="px-5 py-3 border-t border-gray-800/60">
            {notification}
          </div>
        )}

        {footer && (
          <div className="px-5 py-4 border-t border-gray-800 flex justify-end gap-2">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}
