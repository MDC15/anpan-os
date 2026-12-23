import { create } from "zustand";
import { api } from "../lib/api";
import {
  parseAppearance, readCachedAppearance, sameAppearance, writeCachedAppearance, type Appearance,
} from "../lib/appearance";

/** The browser's storage, or null where site data is blocked (reading the property throws). */
function browserStorage(): Storage | null {
  try { return typeof window === "undefined" ? null : window.localStorage; } catch { return null; }
}

interface AppearanceState extends Appearance {
  /**
   * Fetch the appearance and adopt it. Only a signed-in browser may read it, so this is for
   * after the session starts. A failed fetch keeps what is shown, and so does an answer to a
   * read made before a save was adopted: it is older than that save.
   */
  load: () => Promise<void>;
  /** Adopt `appearance` (from a save, or a read) and remember it for the next visit. */
  apply: (appearance: Appearance) => void;
}

/**
 * How many times a save's answer was adopted by `apply` from outside (the Server settings page).
 * `load` notes this when it asks and drops its answer if it moved: whatever it read was the
 * server's state before that save. Counted rather than compared by version, because a restored
 * backup can bring an older record whose version is lower than the one cached here.
 */
let adoptedSaves = 0;
/**
 * Reads are numbered as they are asked for, and the newest number adopted is kept: two can be
 * in flight at once (the session starting, and a settings page left), and an older one that
 * answers last carries older state than the newer one already shown.
 */
let readsAsked = 0;
let newestReadAdopted = 0;

/**
 * The signed-in app's appearance, shared by the pages that can show the wallpaper. Starts from
 * the copy cached in localStorage, so the first paint already shows the right one; `load`
 * brings it up to date.
 */
export const useAppearanceStore = create<AppearanceState>((set, get) => {
  /** Show `next` and remember it, unless it is what is shown already. */
  const take = (next: Appearance) => {
    const { wallpaperUrl, pages, veil, panelOpacity, panelBlur, version } = get();
    if (sameAppearance(next, { wallpaperUrl, pages, veil, panelOpacity, panelBlur, version })) return;
    set({
      wallpaperUrl: next.wallpaperUrl, pages: next.pages, veil: next.veil,
      panelOpacity: next.panelOpacity, panelBlur: next.panelBlur, version: next.version,
    });
    writeCachedAppearance(browserStorage(), next);
  };

  return {
    ...readCachedAppearance(browserStorage()),

    apply(next) {
      adoptedSaves++;
      take(next);
    },

    async load() {
      const asked = adoptedSaves;
      const mine = ++readsAsked;
      try {
        const { data } = await api.api.appearance.get();
        const appearance = parseAppearance(data);
        if (appearance && adoptedSaves === asked && mine > newestReadAdopted) {
          newestReadAdopted = mine;
          take(appearance);
        }
      } catch {
        // Offline or the server is restarting: the cached copy, or the default, stays.
      }
    },
  };
});
