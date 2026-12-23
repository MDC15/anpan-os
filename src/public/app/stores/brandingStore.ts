import { create } from "zustand";
import { api } from "../lib/api";
import {
  nextTabTitle, parseBranding, readCachedBranding, sameBranding, writeCachedBranding,
  type Branding,
} from "../lib/branding";

/** The browser's storage, or null where site data is blocked (reading the property throws). */
function browserStorage(): Storage | null {
  try { return typeof window === "undefined" ? null : window.localStorage; } catch { return null; }
}

interface BrandingState extends Branding {
  /**
   * Fetch the public branding and adopt it. A failed fetch keeps what is shown, and so does an
   * answer to a read made before a save was adopted: it is older than that save.
   */
  load: () => Promise<void>;
  /** Adopt `branding` (from a save, or a read) and remember it for the next visit. */
  apply: (branding: Branding) => void;
}

/**
 * How many times a save's answer was adopted by `apply` from outside (the Server settings page).
 * The public read has no revision to compare, so `load` notes this when it asks and drops its
 * answer if it moved: whatever it read was the server's state before that save.
 */
let adoptedSaves = 0;
/**
 * Public reads are numbered as they are asked for, and the newest number adopted is kept: two
 * can be in flight at once (each late answer after leaving the settings page asks again), and an
 * older one that answers last carries older state than the newer one already shown.
 */
let readsAsked = 0;
let newestReadAdopted = 0;

/**
 * The login screen's branding, shared by every page: the title for the heading and the tab,
 * the logo and the background. Starts from the copy cached in localStorage, so the first
 * paint already shows the right ones; `load` brings it up to date.
 */
export const useBrandingStore = create<BrandingState>((set, get) => {
  /** Show `next` and remember it, unless it is what is shown already. */
  const take = (next: Branding) => {
    const { title, logoUrl, backgroundUrl, cardOpacity, cardBlur } = get();
    if (sameBranding(next, { title, logoUrl, backgroundUrl, cardOpacity, cardBlur })) return;
    set({ title: next.title, logoUrl: next.logoUrl, backgroundUrl: next.backgroundUrl, cardOpacity: next.cardOpacity, cardBlur: next.cardBlur });
    writeCachedBranding(browserStorage(), next);
  };

  return {
    ...readCachedBranding(browserStorage()),

    apply(next) {
      adoptedSaves++;
      take(next);
    },

    async load() {
      const asked = adoptedSaves;
      const mine = ++readsAsked;
      try {
        const { data } = await api.api.branding.get();
        const branding = parseBranding(data);
        if (branding && adoptedSaves === asked && mine > newestReadAdopted) {
          newestReadAdopted = mine;
          take(branding);
        }
      } catch {
        // Offline or the server is restarting: the cached copy, or the default, stays.
      }
    },
  };
});

// The tab's title follows the branding, on every page. Only while it still shows the brand's
// own title; see nextTabTitle.
if (typeof document !== "undefined") {
  useBrandingStore.subscribe((state, previous) => {
    if (state.title !== previous.title) document.title = nextTabTitle(document.title, previous.title, state.title);
  });
}
