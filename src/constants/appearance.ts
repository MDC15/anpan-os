/**
 * Limits and defaults of the signed-in app's look (the wallpaper behind Home, Files and the App
 * Store), shared by the server routes and the browser so the two cannot disagree. Plain values
 * only: the browser bundle imports this.
 *
 * Unlike the login screen's branding (constants/branding.ts), none of this is public: it is
 * served to signed-in browsers only.
 */

/** The pages that can show the wallpaper, each with its own on/off switch. */
export const APPEARANCE_PAGES = ["home", "files", "store"] as const;
export type AppearancePage = (typeof APPEARANCE_PAGES)[number];

/** What each page is called in the settings and in messages. */
export const APPEARANCE_PAGE_LABEL: Readonly<Record<AppearancePage, string>> = {
  home: "Home",
  files: "Files",
  store: "App Store",
};

/** Which pages show the wallpaper. */
export type AppearancePages = Readonly<Record<AppearancePage, boolean>>;

/** About 5 MB: the browser shrinks a picture before sending, so this is only a ceiling. */
export const WALLPAPER_MAX_BYTES = 5 * 1024 * 1024;

/** The longest side the browser shrinks a wallpaper to, in pixels. */
export const WALLPAPER_MAX_EDGE = 1920;

/**
 * The veil over the picture, in percent: a layer in the page's own colour (dark in the dark
 * theme, pale in the light one) so text sitting straight on the picture keeps its contrast. It
 * stops at 80 %, because beyond that there is no picture left to personalise with.
 */
export const VEIL_MIN = 0;
export const VEIL_MAX = 80;
export const VEIL_DEFAULT = 45;

/**
 * How opaque the panels on the page (cards, tiles, bars) are over the picture, in percent: 100
 * is the solid panel the app has without a wallpaper. The default is above the readability
 * floor for the default veil (see panelOpacityFloor in the browser's lib/appearance).
 */
export const PANEL_OPACITY_MIN = 0;
export const PANEL_OPACITY_MAX = 100;
export const PANEL_OPACITY_DEFAULT = 80;

/** Blurring the picture behind a see-through panel is on by default: it keeps text legible. */
export const PANEL_BLUR_DEFAULT = true;

/** The wallpaper's address; the browser validates cached URLs against this shape. */
export const WALLPAPER_URL_RE = /^\/api\/appearance\/wallpaper\?v=\d+$/;

/** Whether `value` is a veil an admin may choose: a whole percentage within the range. */
export function isVeil(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= VEIL_MIN && value <= VEIL_MAX;
}

/** Whether `value` is a panel opacity an admin may choose: a whole percentage within the range. */
export function isPanelOpacity(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= PANEL_OPACITY_MIN && value <= PANEL_OPACITY_MAX;
}

/** Whether `value` is a complete set of page switches. */
export function isAppearancePages(value: unknown): value is AppearancePages {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return APPEARANCE_PAGES.every(page => typeof record[page] === "boolean");
}
