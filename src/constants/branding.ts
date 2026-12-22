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

/**
 * How opaque the sign-in card is over a background picture, in percent: solid by default, and
 * as see-through as the admin likes, down to none at all. With no picture it is always solid.
 */
export const CARD_OPACITY_DEFAULT = 100;
export const CARD_OPACITY_MIN = 0;
export const CARD_OPACITY_MAX = 100;

/**
 * Below these, small text on the card can fall under WCAG AA over the brightest or darkest part
 * of a picture: the light theme's card is pale with dark text, so it needs to stay more solid.
 * tests/branding-contrast.test.ts holds these numbers to that worst case. Real pictures are
 * rarely that extreme (and the optional blur helps), so lower values are allowed; the settings
 * page warns.
 */
export const CARD_OPACITY_READABLE: Readonly<Record<"dark" | "light", number>> = { dark: 60, light: 75 };

/** Whether `value` is an opacity an admin may choose: a whole percentage within the range. */
export function isCardOpacity(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= CARD_OPACITY_MIN && value <= CARD_OPACITY_MAX;
}
