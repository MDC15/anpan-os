import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { X } from "lucide-react";

/** At this width and above a side panel sits beside the page; below it, it slides in over it. */
const WIDE_QUERY = "(min-width: 64rem)";

function subscribeWide(callback: () => void) {
  const query = matchMedia(WIDE_QUERY);
  query.addEventListener("change", callback);
  return () => query.removeEventListener("change", callback);
}
const isWide = () => matchMedia(WIDE_QUERY).matches;

/**
 * The open state of a side panel, which depends on the screen.
 *
 * On a wide screen the panel is a sidebar that can be collapsed, and the choice is kept
 * for next time. On a phone or tablet it is a drawer that starts closed every time: the
 * screen is the page's, and the panel opens on demand.
 */
export function useSidePanel(storageKey: string) {
  const wide = useSyncExternalStore(subscribeWide, isWide, () => true);
  const [wideOpen, setWideOpen] = useState(() => {
    try { return localStorage.getItem(storageKey) !== "false"; } catch { return true; }
  });
  const [drawerOpen, setDrawerOpen] = useState(false);
  // A drawer left open when the screen widened is not opened again when it narrows.
  useEffect(() => { if (wide) setDrawerOpen(false); }, [wide]);

  const setOpen = useCallback((open: boolean) => {
    if (!isWide()) return setDrawerOpen(open);
    setWideOpen(open);
    try { localStorage.setItem(storageKey, String(open)); } catch { /* not kept */ }
  }, [storageKey]);

  const open = wide ? wideOpen : drawerOpen;
  return { open, wide, setOpen, toggle: () => setOpen(!open) };
}

interface SidePanelProps {
  /** For the toggle's aria-controls. */
  id: string;
  /** What the panel is, for screen readers and the drawer's heading. */
  label: string;
  side: "left" | "right";
  panel: ReturnType<typeof useSidePanel>;
  /** Classes for the sidebar form: its width, border and padding. */
  className?: string;
  children: ReactNode;
}

/**
 * A panel beside the page on a wide screen, collapsed or not, and a drawer over it on a
 * narrow one. Its toggle lives with the page's other controls, and carries
 * `aria-expanded={panel.open}` and `aria-controls={id}`.
 */
export function SidePanel({ id, label, side, panel, className = "", children }: SidePanelProps) {
  if (panel.wide) {
    return panel.open
      ? <aside id={id} aria-label={label} className={`shrink-0 overflow-y-auto ${className}`}>{children}</aside>
      : null;
  }
  return (
    <SideDrawer id={id} label={label} side={side} open={panel.open} onClose={() => panel.setOpen(false)}>
      {children}
    </SideDrawer>
  );
}

/**
 * A drawer that slides in from the side: a modal dialog with a horizontal scroller that
 * snaps open or closed, so it follows a swipe and keeps going when let go. The rest of the
 * page is inert meanwhile, and focus returns to the toggle after. See .side-drawer in
 * global.css.
 */
function SideDrawer({ id, label, side, open, onClose, children }: {
  id: string; label: string; side: "left" | "right"; open: boolean; onClose: () => void; children: ReactNode;
}) {
  const dialogRef   = useRef<HTMLDialogElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const sheetRef    = useRef<HTMLDivElement>(null);
  const closeRef    = useRef<HTMLButtonElement>(null);
  const titleId     = useId();
  // Kept in a ref, so the dialog's close handler set up once always reports to the latest one.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // When the slide in began (performance.now), or null before it has. The sheet's position
  // from before then says nothing: it may be where the drawer starts, or out of sight.
  const slideStartRef = useRef<number | null>(null);
  // Whether the sheet has been seen since then, so that leaving the screen means closing.
  const seenRef = useRef(false);
  // A slide in still waiting to begin, called off by a dismissal that comes first.
  const pendingRef = useRef(false);

  // Where the scroller sits when the drawer is out of sight, and when it is all in view.
  const shut   = useCallback((s: HTMLDivElement) => (side === "left" ? s.scrollWidth : 0), [side]);
  const opened = useCallback((s: HTMLDivElement) => (side === "left" ? 0 : s.scrollWidth), [side]);

  const slideOut = useCallback(() => {
    const dialog = dialogRef.current, scroller = scrollerRef.current;
    if (!dialog || !scroller) return;
    // Dismissed before it came into view: nothing to slide, and nothing the observer would
    // see leave. Call off the slide in and close.
    if (pendingRef.current || !seenRef.current) {
      pendingRef.current = false;
      slideStartRef.current = null;
      if (dialog.open) dialog.close();
      return;
    }
    scroller.scrollTo({ left: shut(scroller), behavior: "auto" });
  }, [shut]);

  // Closed once the sheet has left the screen, however it got there: a swipe, the backdrop,
  // the Close button or Escape. Closing the dialog earlier would cut its slide short. The
  // dialog's own close event then tells the page, which also covers a close the browser
  // made by itself, such as on a second quick Escape.
  useEffect(() => {
    const dialog = dialogRef.current, sheet = sheetRef.current;
    if (!dialog || !sheet) return;
    const gone = 1 / window.innerWidth;
    const observer = new IntersectionObserver(entries => {
      const since = slideStartRef.current;
      // In order: one batch can hold both "came into view" and "left it" when a swipe turns
      // the drawer back while it is still sliding in.
      for (const entry of entries) {
        if (since === null || entry.time < since) continue;
        if (entry.intersectionRatio >= gone) seenRef.current = true;
        // Seen and now gone: swiped away, also halfway through sliding in, or slid out.
        else if (seenRef.current && dialog.open) dialog.close();
      }
    }, { root: dialog, threshold: [gone, 1] });
    observer.observe(sheet);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current, scroller = scrollerRef.current;
    if (!dialog || !scroller) return;
    if (!open) {
      if (dialog.open) slideOut();
      return;
    }
    if (dialog.open) return;
    slideStartRef.current = null;
    seenRef.current = false;
    pendingRef.current = true;
    dialog.showModal();
    // React's autoFocus is not the attribute a dialog looks for. Without preventScroll the
    // focus would move the scroller to the sheet at once, and there would be no slide.
    closeRef.current?.focus({ preventScroll: true });
    let cancelled = false;
    void (async () => {
      // Without scroll-initial-target the drawer would appear already open, with no slide.
      if (!CSS.supports("scroll-initial-target", "nearest")) {
        scroller.scrollTo({ left: shut(scroller), behavior: "instant" });
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      }
      if (cancelled || !pendingRef.current) return;
      pendingRef.current = false;
      slideStartRef.current = performance.now();
      scroller.scrollTo({ left: opened(scroller), behavior: "auto" });
    })();
    return () => { cancelled = true; };
  }, [open, opened, shut, slideOut]);

  // Also closed when its scrolling comes to rest at the closed position, whatever the observer
  // saw on the way: the drawer must never stay modal with its sheet out of sight.
  useEffect(() => {
    const scroller = scrollerRef.current, dialog = dialogRef.current;
    if (!scroller || !dialog) return;
    const onScrollEnd = () => {
      if (!dialog.open || pendingRef.current || slideStartRef.current === null) return;
      if (Math.abs(scroller.scrollLeft - shut(scroller)) <= 1 || Math.abs(scroller.scrollLeft - (shut(scroller) - scroller.clientWidth)) <= 1) {
        dialog.close();
      }
    };
    scroller.addEventListener("scrollend", onScrollEnd);
    return () => scroller.removeEventListener("scrollend", onScrollEnd);
  }, [shut]);

  // The backdrop's dimming follows the swipe; where CSS cannot do that, this does.
  useEffect(() => {
    const scroller = scrollerRef.current, dialog = dialogRef.current, sheet = sheetRef.current;
    if (!scroller || !dialog || !sheet || CSS.supports("animation-timeline: scroll()")) return;
    const onScroll = () => {
      const hidden = side === "left" ? scroller.scrollLeft : scroller.scrollWidth - scroller.clientWidth - scroller.scrollLeft;
      dialog.style.setProperty("--drawer-backdrop", String(Math.max(0, 1 - hidden / sheet.offsetWidth)));
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => scroller.removeEventListener("scroll", onScroll);
  }, [side]);

  return (
    <dialog
      ref={dialogRef}
      id={id}
      aria-labelledby={titleId}
      data-side={side}
      className="side-drawer"
      // A tap on the dimmed part, outside the sheet.
      onClick={e => { if (!sheetRef.current?.contains(e.target as Node)) slideOut(); }}
      onClose={() => onCloseRef.current()}
      // Escape slides it out instead of closing it at once.
      onCancel={e => { if (e.cancelable) { e.preventDefault(); slideOut(); } }}
    >
      <div ref={scrollerRef} className="side-drawer-scroller">
        <div ref={sheetRef} className="side-drawer-sheet bg-gray-950 border-gray-800 text-white">
          <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-gray-800">
            <h2 id={titleId} className="text-sm font-semibold">{label}</h2>
            <button
              ref={closeRef}
              type="button"
              onClick={slideOut}
              aria-label={`Close ${label.toLowerCase()}`}
              className="min-h-11 min-w-11 -mr-2 flex items-center justify-center rounded-lg text-gray-400 hover:text-white hover:bg-gray-800 transition-colors"
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>
          <div className="overflow-y-auto min-h-0">{open && children}</div>
        </div>
      </div>
    </dialog>
  );
}
