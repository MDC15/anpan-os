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
  /** Fetch the public branding and adopt it. A failed fetch keeps what is shown. */
  load: () => Promise<void>;
  /** Adopt `branding` (from the server) and remember it for the next visit. */
  apply: (branding: Branding) => void;
}

/**
 * The login screen's branding, shared by every page: the title for the heading and the tab,
 * the logo and the background. Starts from the copy cached in localStorage, so the first
 * paint already shows the right ones; `load` brings it up to date.
 */
export const useBrandingStore = create<BrandingState>((set, get) => ({
  ...readCachedBranding(browserStorage()),

  apply(next) {
    const { title, logoUrl, backgroundUrl, cardOpacity, cardBlur } = get();
    if (sameBranding(next, { title, logoUrl, backgroundUrl, cardOpacity, cardBlur })) return;
    set({ title: next.title, logoUrl: next.logoUrl, backgroundUrl: next.backgroundUrl, cardOpacity: next.cardOpacity, cardBlur: next.cardBlur });
    writeCachedBranding(browserStorage(), next);
  },

  async load() {
    try {
      const { data } = await api.api.branding.get();
      const branding = parseBranding(data);
      if (branding) get().apply(branding);
    } catch {
      // Offline or the server is restarting: the cached copy, or the default, stays.
    }
  },
}));

// The tab's title follows the branding, on every page. Only while it still shows the brand's
// own title; see nextTabTitle.
if (typeof document !== "undefined") {
  useBrandingStore.subscribe((state, previous) => {
    if (state.title !== previous.title) document.title = nextTabTitle(document.title, previous.title, state.title);
  });
}
