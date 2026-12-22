/**
 * The size maths of a live preview: a screen drawn at its real size (a desktop's or a phone's)
 * and shrunk with `transform: scale()` into the space a settings page has for it. Pure, so
 * tests can run it.
 */

export interface Size {
  width: number;
  height: number;
}

/** The screens a preview can imitate, in CSS pixels. */
export const PREVIEW_SCREENS = {
  desktop: { width: 1280, height: 800 },
  phone: { width: 390, height: 844 },
} as const satisfies Record<string, Size>;

export type PreviewScreen = keyof typeof PREVIEW_SCREENS;

/** How a screen is drawn: its scale, and the frame (the scaled screen's outline) in CSS pixels. */
export interface PreviewFit {
  scale: number;
  width: number;
  height: number;
}

const positive = (n: number) => Number.isFinite(n) && n > 0;

/**
 * The largest scale at which `screen` fits within `available`, never above 1: a preview is
 * shrunk to fit, not blown up past the real size. The frame keeps the screen's shape, and is
 * rounded down so it never spills a pixel past the space.
 *
 * `available.height` may be Infinity, where only the width limits. Null while there is no
 * space yet (a hidden or unmeasured container) or for a screen that is not a real size.
 */
export function fitPreview(screen: Size, available: Size): PreviewFit | null {
  if (!positive(screen.width) || !positive(screen.height)) return null;
  if (!positive(available.width) || !(available.height > 0)) return null;
  const scale = Math.min(1, available.width / screen.width, available.height / screen.height);
  // The nudge keeps 844 × (600 / 844), which is 599.999…, at the 600 it means.
  const down = (n: number) => Math.floor(n + 1e-6);
  return {
    scale,
    width: down(screen.width * scale),
    height: down(screen.height * scale),
  };
}
