import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { color, contrast, linearRgb, type Theme } from "./theme-colors";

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
