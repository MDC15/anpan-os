/**
 * Whether text stays readable on a see-through panel over the wallpaper: the maths behind the
 * settings page's warning. Pure, so tests can run it.
 *
 * A panel (a card, a tile, a bar) is the theme's panel colour at `panelOpacity` over the
 * picture, and the picture itself sits under a veil in the page's colour. Nobody knows which
 * picture an admin will choose, so the worst two are judged: pure black and pure white, the
 * extremes a real photo lies between. Small text must meet WCAG AA (4.5:1) over both.
 *
 * The colours below are the theme tokens as theme.css states them; tests/appearance-contrast
 * holds them to the stylesheet, so a restyle cannot leave this maths judging old colours.
 */

import { VEIL_MAX, VEIL_MIN } from "../../../constants/appearance";

export type ThemeName = "dark" | "light";

/** An sRGB colour as bytes. */
export type Rgb = readonly [number, number, number];

/** The colours of one theme that decide readability on a panel. */
export interface ReadabilityPalette {
  /** `--color-gray-900`: what `bg-gray-900` panels are made of. */
  panel: string;
  /** `--color-gray-950`: the page's colour, which the veil is made of. */
  veil: string;
  /**
   * The inks small text on a panel uses, strongest to weakest: `text-white`, `text-gray-400`,
   * `text-gray-500` (App Store taglines, most captions) and `text-gray-600` (small labels and
   * hints). The weakest decides the floor, so every one used for real text must be listed.
   * `text-gray-700` is left out on purpose: the pages use it only for separators ("·"), a drag
   * handle's icon and a few placeholder hints, never for something a person must read.
   */
  inks: readonly string[];
}

export const READABILITY_PALETTE: Readonly<Record<ThemeName, ReadabilityPalette>> = {
  dark: { panel: "#101828", veil: "#030712", inks: ["#ffffff", "#b9bfcb", "#a7aebc", "#959dac"] },
  light: { panel: "#ffffff", veil: "#f3f4f6", inks: ["#101828", "#3f495a", "#4a5466", "#535c6e"] },
};

/** The two pictures nothing can be worse than. */
const EXTREME_PICTURES = ["#000000", "#ffffff"] as const;

/** WCAG AA for small text. */
export const AA = 4.5;

/**
 * What the floors aim for: AA plus a little. The palette above is rounded to whole bytes and the
 * browser rounds each layer it composites, so the real ratio can differ from this maths by a few
 * hundredths; the margin keeps "at the floor" meaning AA, not almost AA.
 */
export const TARGET_CONTRAST = AA + 0.15;

/** A `#rrggbb` colour as bytes. */
export function rgbOf(hex: string): Rgb {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) throw new Error(`not a #rrggbb colour: ${hex}`);
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** `top` painted at `alpha` (0–1) over `back`, in sRGB as browsers composite, to whole bytes. */
export function mix(top: Rgb, back: Rgb, alpha: number): Rgb {
  return [0, 1, 2].map(i => Math.round(alpha * top[i]! + (1 - alpha) * back[i]!)) as unknown as Rgb;
}

/** WCAG relative luminance of an sRGB colour. */
export function luminance([r, g, b]: Rgb): number {
  const lin = (c: number) => { const s = c / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG contrast ratio between two sRGB colours. */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * The panel as it ends up over `picture` (a hex colour) with the wallpaper's `veil` and the
 * panel's `opacity`, both in percent.
 */
export function panelOver(theme: ThemeName, picture: string, veil: number, opacity: number): Rgb {
  const palette = READABILITY_PALETTE[theme];
  const veiled = mix(rgbOf(palette.veil), rgbOf(picture), veil / 100);
  return mix(rgbOf(palette.panel), veiled, opacity / 100);
}

/** The weakest contrast of the theme's inks on the panel, over the worse of the two extreme pictures. */
export function worstContrast(theme: ThemeName, veil: number, opacity: number): number {
  const palette = READABILITY_PALETTE[theme];
  let worst = Infinity;
  for (const picture of EXTREME_PICTURES) {
    const panel = panelOver(theme, picture, veil, opacity);
    for (const ink of palette.inks) worst = Math.min(worst, contrastRatio(rgbOf(ink), panel));
  }
  return worst;
}

/**
 * The lowest panel opacity (a multiple of 5, in percent) from which small text meets AA over
 * any picture in this theme, with this veil. The dark theme needs more opacity at a weak veil
 * (a white picture under a light-grey panel); the light theme needs more at any veil, since a
 * black picture is darker than a pale veil can lift it. Everything at or above it is readable.
 */
export function panelOpacityFloor(theme: ThemeName, veil: number): number {
  const v = Math.min(VEIL_MAX, Math.max(VEIL_MIN, veil));
  let floor = 100;
  for (let opacity = 100; opacity >= 0; opacity -= 5) {
    if (worstContrast(theme, v, opacity) < TARGET_CONTRAST) break;
    floor = opacity;
  }
  return floor;
}

/** Both themes' floors: each visitor has their own theme, so a warning has to name both. */
export function panelOpacityFloors(veil: number): Record<ThemeName, number> {
  return { dark: panelOpacityFloor("dark", veil), light: panelOpacityFloor("light", veil) };
}

/** Whether `opacity` is at or above both themes' floors for `veil`: no warning needed. */
export function panelReadable(veil: number, opacity: number): boolean {
  const floors = panelOpacityFloors(veil);
  return opacity >= floors.dark && opacity >= floors.light;
}
