import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { color, contrast, linearRgb, type Theme } from "./theme-colors";
import { CARD_OPACITY_READABLE } from "../src/constants/branding";

/**
 * On the sign-in screens over a background picture, the theme switcher sits on a translucent
 * chip of the page colour (the heading is inside the solid card there). The picture can be
 * anything, so the worst case is the chip over pure black (light theme: a pale chip over black
 * is at its darkest) and over pure white (dark theme: a dark chip over white is at its palest).
 */

const source = await Bun.file(join(import.meta.dir, "../src/public/app/components/AuthCard.tsx")).text();
/** The panel's opacity as AuthCard writes it: `bg-gray-950/90`. */
const alpha = Number(/bg-gray-950\/(\d+)/.exec(source)?.[1]) / 100;

/** A colour as sRGB bytes. */
function srgb(value: string): [number, number, number] {
  const encode = (c: number) => Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055));
  return linearRgb(value).map(encode) as [number, number, number];
}

/** `value` painted at `alpha` over `behind` (browsers composite in sRGB), as a hex colour. */
function over(value: string, behind: string): string {
  const top = srgb(value);
  const back = srgb(behind);
  return "#" + top.map((c, i) => Math.round(alpha * c + (1 - alpha) * back[i]!).toString(16).padStart(2, "0")).join("");
}

test("AuthCard's panel has an opacity this test can read", () => {
  expect(alpha).toBeGreaterThan(0.5);
  expect(alpha).toBeLessThanOrEqual(1);
});

describe.each(["dark", "light"] as Theme[])("%s theme", theme => {
  for (const [behind, what] of [["#000000", "a black picture"], ["#ffffff", "a white picture"]] as const) {
    test(`the switcher icon (and any text on a chip of this kind) meets WCAG AA over ${what}`, () => {
      const panel = over(color(theme, "--color-gray-950"), behind);
      // Strong text (--ink-white) and the switcher's icon (--ink-gray-400).
      for (const ink of ["--ink-white", "--ink-gray-400"]) {
        expect(contrast(color(theme, ink), panel)).toBeGreaterThanOrEqual(4.5);
      }
    });
  }
});

/** The veil over the picture as AuthCard writes it: `bg-black/45`. */
const veil = Number(/bg-black\/(\d+)/.exec(source)?.[1]) / 100;

/** `top` painted at `a` over `back`, in sRGB as browsers do, as a hex colour. */
function mix(top: string, back: string, a: number): string {
  const t = srgb(top);
  const b = srgb(back);
  return "#" + t.map((c, i) => Math.round(a * c + (1 - a) * b[i]!).toString(16).padStart(2, "0")).join("");
}

describe.each(["dark", "light"] as Theme[])("the see-through card, %s theme", theme => {
  test("at the opacity the settings page calls readable, small text meets WCAG AA over any picture", () => {
    expect(veil).toBeGreaterThan(0);
    const a = CARD_OPACITY_READABLE[theme] / 100;
    for (const picture of ["#000000", "#ffffff"]) {
      const card = mix(color(theme, "--color-gray-900"), mix("#000000", picture, veil), a);
      for (const ink of ["--ink-white", "--ink-gray-400"]) {
        expect(contrast(color(theme, ink), card)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
