/**
 * Limits and defaults of the login-screen branding, shared by the server routes and the
 * browser so the two cannot disagree. Plain values only: the browser bundle imports this.
 */

/** What the heading says until an admin chooses a title, and again when it is removed. */
export const DEFAULT_BRANDING_TITLE = "anpan-os";

/** The longest title, in characters (code points, so an emoji counts once). */
export const BRANDING_TITLE_MAX = 60;

/** About 1 MB: a logo is shown at 64 px. */
export const LOGO_MAX_BYTES = 1024 * 1024;

/** About 5 MB: the browser shrinks a background before sending, so this is only a ceiling. */
export const BACKGROUND_MAX_BYTES = 5 * 1024 * 1024;

/** The two images a login screen can carry. */
export const BRANDING_IMAGE_KINDS = ["logo", "background"] as const;
export type BrandingImageKind = (typeof BRANDING_IMAGE_KINDS)[number];

/** Per-kind size ceilings. */
export const BRANDING_IMAGE_MAX_BYTES: Readonly<Record<BrandingImageKind, number>> = {
  logo: LOGO_MAX_BYTES,
  background: BACKGROUND_MAX_BYTES,
};

/** Where the public pieces live. The browser validates cached URLs against this shape. */
export const BRANDING_URL_RE = /^\/api\/branding\/(logo|background)\?v=\d+$/;
