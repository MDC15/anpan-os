import { useEffect, useRef, useSyncExternalStore } from "react";
import { ChevronDown } from "lucide-react";
import { anyDialogOpen } from "../../components/Dialog";
import { useMusicStore } from "../../stores/musicStore";
import type { PlayerTab } from "../../stores/musicStore";
import { NowPlayingTab, PlaylistsTab, QueueTab } from "./PlayerTabs";

/** The element id of the expanded player, for the controls that open it (aria-controls). */
export const PLAYER_PANEL_ID = "music-player-panel";

const TABS: { id: PlayerTab; label: string }[] = [
  { id: "playing",   label: "Now playing" },
  { id: "queue",     label: "Queue" },
  { id: "playlists", label: "Playlists" },
];

/** Below Tailwind's `sm`: the player is a sheet over the page rather than a card beside it. */
const NARROW = "(max-width: 639.98px)";
const isNarrow = () => window.matchMedia(NARROW).matches;

function subscribeNarrow(callback: () => void) {
  const query = window.matchMedia(NARROW);
  query.addEventListener("change", callback);
  return () => query.removeEventListener("change", callback);
}
/** Whether the player is a sheet (a phone) rather than a card beside the page. */
function useNarrow(): boolean {
  return useSyncExternalStore(subscribeNarrow, isNarrow, () => false);
}

const TABBABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// ── The phone's back button ─────────────────────────────────────────────────
//
// On a phone the sheet covers the page, and the back button is how people expect to put it
// away. Opening it there adds a history entry for the same address, which Back takes away;
// closing it any other way takes the entry away itself, so Back afterwards goes where it
// went before. On a wider screen the card sits beside the page and Back is left alone.

const MARK = "anpanMusicSheet";
/** A history entry of ours is on top of the stack. */
let pushed = false;

function sheetOpened(): void {
  if (pushed || !isNarrow()) return;
  history.pushState({ ...(history.state as object | null), [MARK]: true }, "");
  pushed = true;
}

/** Take our entry away, if it is there; resolves once it is gone and the address is settled. */
export function sheetClosed(): Promise<void> {
  if (!pushed) return Promise.resolve();
  pushed = false;
  return new Promise(resolve => {
    window.addEventListener("popstate", () => resolve(), { once: true });
    history.back();
  });
}

/**
 * The expanded Music Player: three tabs (now playing, the queue, the playlists) in one column.
 *
 * On a wide screen a card in the bottom-right corner, in place of the player bar (which steps
 * aside while it is up), with the page
 * beside it still in use: it is not modal, and Escape (from inside it) puts it away. On a phone
 * a sheet over nearly the whole screen, put away by its button, a tap above it, Escape or Back.
 *
 * Shown and hidden through the store (panelOpen), so the bar, the menu, Home and Files can all
 * open it.
 */
export function PlayerPanel({ onShowInFiles }: { onShowInFiles: (path: string) => void }) {
  const open = useMusicStore(s => s.panelOpen);
  const tab = useMusicStore(s => s.panelTab);
  const queued = useMusicStore(s => s.queue.tracks.length);
  const { closePanel, setPanelTab } = useMusicStore.getState();
  const tabRefs = useRef<Partial<Record<PlayerTab, HTMLButtonElement | null>>>({});
  /** What had focus when the panel opened, to give it back when it closes. */
  const opener = useRef<HTMLElement | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  const narrow = useNarrow();

  // Opening: the history entry on a phone, and focus to the tab shown. Closing: the entry
  // away again, and focus back where it was, unless the user has moved it elsewhere.
  useEffect(() => {
    if (open) {
      // Not the body: opened from the bar, its button is removed as the panel mounts and focus
      // has already fallen to the body, which is no place to give it back to.
      const active = document.activeElement;
      opener.current = active instanceof HTMLElement && active !== document.body ? active : null;
      sheetOpened();
      tabRefs.current[useMusicStore.getState().panelTab]?.focus();
      return;
    }
    void sheetClosed();
    const back = opener.current;
    opener.current = null;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    // The bar's button that opened it was hidden while it was up and is a new element now:
    // focus goes to that one, which is where the player went.
    const target = back?.isConnected ? back : document.querySelector<HTMLElement>(`[aria-controls="${PLAYER_PANEL_ID}"]`);
    target?.focus();
  }, [open]);

  // The window narrowed (a phone turned, a window resized) with the card up: it is a sheet now,
  // and focus left on the page behind it would be out of reach of the Tab loop. Brought in,
  // without touching where it returns to when the player closes.
  useEffect(() => {
    if (!open || !narrow || anyDialogOpen()) return;
    const panel = panelRef.current;
    if (panel && !panel.contains(document.activeElement)) tabRefs.current[useMusicStore.getState().panelTab]?.focus();
  }, [open, narrow]);

  // Back on a phone, with the sheet up: it closes the sheet, and the page stays as it was.
  useEffect(() => {
    const onPop = () => {
      if (!pushed || (history.state as Record<string, unknown> | null)?.[MARK]) return;
      pushed = false;
      useMusicStore.getState().closePanel();
    };
    window.addEventListener("popstate", onPop);
    // Signed out with the sheet up: the entry stays in the history, an address like the one
    // beneath it, which is harmless; it is just no longer ours.
    return () => { window.removeEventListener("popstate", onPop); pushed = false; };
  }, []);

  if (!open) return null;

  const select = (next: PlayerTab) => {
    setPanelTab(next);
    tabRefs.current[next]?.focus();
  };
  // Arrows, Home and End move between the tabs, which are one tab stop (the selected one).
  const onTabKey = (e: React.KeyboardEvent) => {
    const i = TABS.findIndex(t => t.id === tab);
    const to = e.key === "ArrowRight" ? (i + 1) % TABS.length
      : e.key === "ArrowLeft" ? (i - 1 + TABS.length) % TABS.length
      : e.key === "Home" ? 0
      : e.key === "End" ? TABS.length - 1
      : -1;
    if (to < 0) return;
    e.preventDefault();
    select(TABS[to]!.id);
  };
  // Escape from inside puts it away; a dialog opened from it takes the key first.
  const onKey = (e: React.KeyboardEvent) => {
    if (e.defaultPrevented || anyDialogOpen()) return;
    if (e.key === "Escape") {
      e.preventDefault();
      closePanel();
      return;
    }
    // A sheet covers the page, which must not be reachable behind it: Tab turns round at its
    // ends. The card beside the page leaves Tab alone.
    if (e.key !== "Tab" || !narrow || !panelRef.current) return;
    // The tabs are one stop, the selected one: a tab with tabIndex -1 is not on the way round.
    const tabbable = [...panelRef.current.querySelectorAll<HTMLElement>(TABBABLE)].filter(el => el.tabIndex >= 0 && el.getClientRects().length > 0);
    const first = tabbable[0], last = tabbable[tabbable.length - 1];
    if (!first || !last) return;
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === panelRef.current)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
  };

  return (
    <>
      {/* The page above the sheet, dimmed: a tap there puts the sheet away. Not on a wide
          screen, where the page beside the card is still in use. */}
      <div className="sm:hidden fixed inset-0 z-40 bg-black/50" aria-hidden="true" onClick={closePanel} />
      <section
        id={PLAYER_PANEL_ID}
        ref={panelRef}
        aria-label="Music Player"
        // A sheet is a modal dialog to a screen reader; the card beside the page is not.
        role={narrow ? "dialog" : undefined}
        aria-modal={narrow ? true : undefined}
        onKeyDown={onKey}
        className={[
          "fixed z-40 flex flex-col bg-gray-900 border border-gray-800 shadow-2xl overflow-hidden",
          // Phone: a sheet from the foot of the screen, over the bar, clear of the home indicator.
          "max-sm:inset-x-0 max-sm:bottom-0 max-sm:top-[max(3rem,env(safe-area-inset-top))] max-sm:rounded-t-2xl max-sm:border-b-0 max-sm:pb-[env(safe-area-inset-bottom)]",
          // Wider: a card in the corner, just above the bar, never taller than the room under the top bar.
          "sm:right-4 sm:w-96 sm:rounded-2xl sm:bottom-[calc(var(--player-bar-h,0px)_+_0.75rem)] sm:h-[min(36rem,calc(100dvh_-_var(--player-bar-h,0px)_-_4.5rem))]",
        ].join(" ")}
      >
        <div className="flex items-center gap-1 px-2 pt-2 border-b border-gray-800 shrink-0">
          <div role="tablist" aria-label="Music Player" onKeyDown={onTabKey} className="flex flex-1 min-w-0">
            {TABS.map(t => {
              const selected = t.id === tab;
              return (
                <button
                  key={t.id}
                  ref={el => { tabRefs.current[t.id] = el; }}
                  type="button"
                  role="tab"
                  id={`${PLAYER_PANEL_ID}-tab-${t.id}`}
                  aria-selected={selected}
                  aria-controls={`${PLAYER_PANEL_ID}-tabpanel`}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => select(t.id)}
                  className={`px-3 py-2 pointer-coarse:py-3 text-xs font-medium border-b-2 -mb-px transition-colors focus-visible:outline-2 focus-visible:outline-amber-500 rounded-t ${selected ? "border-amber-500 text-amber-300" : "border-transparent text-gray-400 hover:text-gray-200"}`}
                >
                  {t.label}
                  {t.id === "queue" && queued > 0 && <span className="ml-1 text-gray-500 tabular-nums">{queued}</span>}
                </button>
              );
            })}
          </div>
          <button type="button" onClick={closePanel} aria-label="Minimize the Music Player" title="Minimize"
            className="inline-flex items-center justify-center w-8 h-8 pointer-coarse:w-11 pointer-coarse:h-11 rounded-full text-gray-400 hover:text-white hover:bg-gray-800 focus-visible:outline-2 focus-visible:outline-amber-500">
            <ChevronDown size={18} aria-hidden="true" />
          </button>
        </div>
        <div
          id={`${PLAYER_PANEL_ID}-tabpanel`}
          role="tabpanel"
          aria-labelledby={`${PLAYER_PANEL_ID}-tab-${tab}`}
          tabIndex={0}
          className="flex-1 min-h-0 overflow-y-auto overscroll-contain focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-amber-500"
        >
          {tab === "playing" && <NowPlayingTab onShowInFiles={onShowInFiles} />}
          {tab === "queue" && <QueueTab />}
          {tab === "playlists" && <PlaylistsTab />}
        </div>
      </section>
    </>
  );
}
