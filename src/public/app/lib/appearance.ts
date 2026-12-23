import {
  APPEARANCE_PAGES, PANEL_BLUR_DEFAULT, PANEL_OPACITY_DEFAULT, VEIL_DEFAULT, WALLPAPER_URL_RE,
  isPanelOpacity, isVeil, type AppearancePage, type AppearancePages,
} from "../../../constants/appearance";

/**
 * The signed-in app's look as the browser holds it: pure logic, no DOM, so tests can run it.
 *
 * What the server answers at GET /api/appearance (signed-in browsers only) is kept in
 * localStorage, and the page paints from that copy at once, then replaces it with the server's
 * answer. The page therefore never flashes the plain background before the wallpaper. The copy
 * holds only the settings and the picture's address, which needs a session to open: nothing
 * private is left in the browser by signing out.
 */

export interface Appearance {
  /** The versioned same-origin address of the picture, or null for none. */
  wallpaperUrl: string | null;
  /** Which pages show it. */
  pages: AppearancePages;
  /** The veil over the picture, in percent. */
  veil: number;
  /** How opaque the panels on the page are, in percent. */
  panelOpacity: number;
  /** Whether the picture behind a see-through panel is blurred. */
  panelBlur: boolean;
  /** The server's counter for the record; 0 for the defaults. */
  version: number;
}

/** localStorage key. */
export const APPEARANCE_CACHE_KEY = "anpan-appearance";

export const DEFAULT_APPEARANCE: Appearance = {
  wallpaperUrl: null,
  pages: { home: true, files: true, store: true },
  veil: VEIL_DEFAULT,
  panelOpacity: PANEL_OPACITY_DEFAULT,
  panelBlur: PANEL_BLUR_DEFAULT,
  version: 0,
};

/**
 * Appearance from an untrusted value (a server answer or a stored copy), or null when it is
 * not an object at all. Fields are checked one by one, so a damaged part falls back to its
 * default instead of discarding the rest; the picture's address must have exactly the shape
 * the server makes, so what the page loads is never an address someone planted.
 */
export function parseAppearance(value: unknown): Appearance | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const pages: Record<AppearancePage, boolean> = { ...DEFAULT_APPEARANCE.pages };
  if (typeof record.pages === "object" && record.pages !== null && !Array.isArray(record.pages)) {
    const given = record.pages as Record<string, unknown>;
    for (const page of APPEARANCE_PAGES) if (typeof given[page] === "boolean") pages[page] = given[page];
  }
  return {
    wallpaperUrl: typeof record.wallpaperUrl === "string" && WALLPAPER_URL_RE.test(record.wallpaperUrl) ? record.wallpaperUrl : null,
    pages,
    veil: isVeil(record.veil) ? record.veil : VEIL_DEFAULT,
    panelOpacity: isPanelOpacity(record.panelOpacity) ? record.panelOpacity : PANEL_OPACITY_DEFAULT,
    panelBlur: typeof record.panelBlur === "boolean" ? record.panelBlur : PANEL_BLUR_DEFAULT,
    version: typeof record.version === "number" && Number.isSafeInteger(record.version) && record.version > 0 ? record.version : 0,
  };
}

/** What an appearance cache needs of the browser's storage. */
export type AppearanceStorage = Pick<Storage, "getItem" | "setItem"> | null;

/** The cached appearance; anything missing, unreadable or not JSON is the default (no wallpaper). */
export function readCachedAppearance(storage: AppearanceStorage): Appearance {
  try {
    const raw = storage?.getItem(APPEARANCE_CACHE_KEY);
    return (raw ? parseAppearance(JSON.parse(raw)) : null) ?? DEFAULT_APPEARANCE;
  } catch {
    return DEFAULT_APPEARANCE;
  }
}

/** Remember `appearance` for the next visit. Storage that is full or blocked is not an error. */
export function writeCachedAppearance(storage: AppearanceStorage, appearance: Appearance): void {
  try {
    storage?.setItem(APPEARANCE_CACHE_KEY, JSON.stringify(appearance));
  } catch {
    // Not remembered; the page still shows it for this visit.
  }
}

/** Two appearances that show the same thing, and are the same answer of the server's. */
export const sameAppearance = (a: Appearance, b: Appearance): boolean =>
  a.wallpaperUrl === b.wallpaperUrl && a.veil === b.veil && a.panelOpacity === b.panelOpacity
  && a.panelBlur === b.panelBlur && a.version === b.version
  && APPEARANCE_PAGES.every(page => a.pages[page] === b.pages[page]);

/**
 * The page that may show the wallpaper at `path`, or null where none may: Home (`/`), Files
 * (`/files…`) and the App Store (`/store…`). Settings, Account, the Terminal and Backups never
 * do, nor does an address nothing renders as one of these pages. The prefixes are the ones
 * App.tsx routes by.
 */
export function wallpaperPageOf(path: string): AppearancePage | null {
  const clean = path.split(/[?#]/, 1)[0] ?? "";
  if (clean === "/" || clean === "") return "home";
  if (clean.startsWith("/files")) return "files";
  if (clean.startsWith("/store")) return "store";
  return null;
}

/** Whether the wallpaper is drawn behind the page at `path`: a picture exists and that page's switch is on. */
export function wallpaperShown(appearance: Appearance, path: string): boolean {
  const page = wallpaperPageOf(path);
  return page !== null && appearance.wallpaperUrl !== null && appearance.pages[page];
}

/**
 * Whether the settings page's preview draws the wallpaper. The preview is a sketch of the Home
 * page, so it follows Home's switch exactly as the real page does ({@link wallpaperShown} at
 * `/`): a picture with the Home switch off shows nothing, like the page.
 */
export function previewShowsWallpaper(appearance: Appearance): boolean {
  return wallpaperShown(appearance, "/");
}

/**
 * What a settings page holds but has not saved yet, for a preview. Each field left undefined
 * shows the saved value.
 */
export interface AppearanceDraft {
  /** A picture chosen but not uploaded (an object URL), shown in place of the saved one. */
  wallpaperUrl?: string | null;
  pages?: AppearancePages;
  veil?: number;
  panelOpacity?: number;
  panelBlur?: boolean;
}

/**
 * The appearance a preview shows: `saved`, with what `draft` changes on top. A pending picture
 * replaces the saved one, and none pending (null or undefined) leaves the saved one, or none
 * when it was removed. A value out of range is ignored, as the server would refuse it.
 */
export function previewAppearance(saved: Appearance, draft: AppearanceDraft): Appearance {
  return {
    wallpaperUrl: draft.wallpaperUrl ?? saved.wallpaperUrl,
    pages: draft.pages ?? saved.pages,
    veil: isVeil(draft.veil) ? draft.veil : saved.veil,
    panelOpacity: isPanelOpacity(draft.panelOpacity) ? draft.panelOpacity : saved.panelOpacity,
    panelBlur: draft.panelBlur ?? saved.panelBlur,
    version: saved.version,
  };
}
