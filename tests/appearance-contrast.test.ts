import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { color, contrast, linearRgb, type Theme } from "./theme-colors";
import {
  READABILITY_PALETTE, TARGET_CONTRAST, panelOpacityFloor, panelOpacityFloors, panelReadable, worstContrast,
} from "../src/public/app/lib/readability";
import { CARD_OPACITY_READABLE } from "../src/constants/branding";
import {
  PANEL_OPACITY_DEFAULT, VEIL_DEFAULT, VEIL_MAX, VEIL_MIN,
} from "../src/constants/appearance";

/**
 * On a see-through panel over the wallpaper, small text must stay readable whatever the picture:
 * the settings page warns below a floor, and these tests hold that floor to the stylesheet's own
 * colours, with the maths done here from theme.css rather than from the code under test.
 *
 * The panel is `--color-gray-900` at the chosen opacity; the picture under it carries a veil in
 * `--color-gray-950`; nobody knows the picture, so the worst two are judged, pure black and pure
 * white. Text is `text-white` (the strongest ink) and `text-gray-400` (secondary).
 */

const themes = ["dark", "light"] as Theme[];
const wallpaperCss = await Bun.file(join(import.meta.dir, "../src/public/wallpaper.css")).text();
const themeCss = await Bun.file(join(import.meta.dir, "../src/public/theme.css")).text();

/** A colour as sRGB bytes. */
function srgb(value: string): [number, number, number] {
  const encode = (c: number) => Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055));
  return linearRgb(value).map(encode) as [number, number, number];
}

/** `top` painted at `a` (0–1) over `back`, in sRGB as browsers do, as a hex colour. */
function mix(top: string, back: string, a: number): string {
  const t = srgb(top);
  const b = srgb(back);
  return "#" + t.map((c, i) => Math.round(a * c + (1 - a) * b[i]!).toString(16).padStart(2, "0")).join("");
}

/** The panel over `picture`, from theme.css, with the veil and the opacity (percent). */
function panel(theme: Theme, picture: string, veil: number, opacity: number): string {
  const veiled = mix(color(theme, "--color-gray-950"), picture, veil / 100);
  return mix(color(theme, "--color-gray-900"), veiled, opacity / 100);
}

const INKS = ["--ink-white", "--ink-gray-400"];

/** The weakest text contrast over either extreme picture. */
function worst(theme: Theme, veil: number, opacity: number): number {
  let low = Infinity;
  for (const picture of ["#000000", "#ffffff"]) {
    const p = panel(theme, picture, veil, opacity);
    for (const ink of INKS) low = Math.min(low, contrast(color(theme, ink), p));
  }
  return low;
}

describe.each(themes)("the readability palette, %s theme", theme => {
  test("is the stylesheet's own colours", () => {
    const palette = READABILITY_PALETTE[theme];
    const near = (a: string, b: string) => srgb(a).every((c, i) => Math.abs(c - srgb(b)[i]!) <= 1);
    expect(near(palette.panel, color(theme, "--color-gray-900"))).toBe(true);
    expect(near(palette.veil, color(theme, "--color-gray-950"))).toBe(true);
    expect(near(palette.inks[0]!, color(theme, "--ink-white"))).toBe(true);
    expect(near(palette.inks[1]!, color(theme, "--ink-gray-400"))).toBe(true);
  });

  test("the solid copies the wallpaper stylesheet reads are the very surfaces panels use", () => {
    expect(color(theme, "--solid-gray-900")).toBe(color(theme, "--color-gray-900"));
    expect(color(theme, "--solid-gray-950")).toBe(color(theme, "--color-gray-950"));
  });

  test("the code's contrast maths agrees with the one done here from the stylesheet", () => {
    for (const veil of [0, 45, 80]) {
      for (const opacity of [0, 40, 80, 100]) {
        expect(worstContrast(theme, veil, opacity)).toBeCloseTo(worst(theme, veil, opacity), 1);
      }
    }
  });

  test("at the floor, small text meets WCAG AA over any picture, at every veil", () => {
    for (let veil = VEIL_MIN; veil <= VEIL_MAX; veil += 5) {
      const floor = panelOpacityFloor(theme, veil);
      expect(worst(theme, veil, floor)).toBeGreaterThanOrEqual(4.5);
      // And at everything above it.
      for (let opacity = floor; opacity <= 100; opacity += 5) expect(worst(theme, veil, opacity)).toBeGreaterThanOrEqual(4.5);
    }
  });

  test("the floor is tight: one step below it fails (so the warning is not cried for nothing)", () => {
    for (let veil = VEIL_MIN; veil <= VEIL_MAX; veil += 5) {
      const floor = panelOpacityFloor(theme, veil);
      if (floor > 0) expect(worst(theme, veil, floor - 5)).toBeLessThan(TARGET_CONTRAST);
    }
  });

  test("a stronger veil never raises the floor", () => {
    let previous = 100;
    for (let veil = VEIL_MIN; veil <= VEIL_MAX; veil += 5) {
      const floor = panelOpacityFloor(theme, veil);
      expect(floor).toBeLessThanOrEqual(previous);
      previous = floor;
    }
  });
});

describe("the defaults are safe", () => {
  test("the default panel opacity is readable at EVERY veil, not only the default one", () => {
    for (let veil = VEIL_MIN; veil <= VEIL_MAX; veil += 5) {
      for (const theme of themes) expect(PANEL_OPACITY_DEFAULT).toBeGreaterThanOrEqual(panelOpacityFloor(theme, veil));
      expect(panelReadable(veil, PANEL_OPACITY_DEFAULT)).toBe(true);
    }
  });

  test("the default veil and opacity together meet AA in both themes", () => {
    for (const theme of themes) expect(worst(theme, VEIL_DEFAULT, PANEL_OPACITY_DEFAULT)).toBeGreaterThanOrEqual(4.5);
  });

  test("the floors are the login card's, worked out for this veil: at the default one no stricter than the card's", () => {
    const floors = panelOpacityFloors(VEIL_DEFAULT);
    expect(floors.dark).toBeLessThanOrEqual(CARD_OPACITY_READABLE.dark);
    expect(floors.light).toBeLessThanOrEqual(CARD_OPACITY_READABLE.light);
    // With no veil the picture itself can be as bright as the page gets, and the floors rise toward the card's worst case.
    expect(panelOpacityFloors(0).dark).toBeGreaterThanOrEqual(CARD_OPACITY_READABLE.dark);
    expect(panelOpacityFloors(0).light).toBeGreaterThanOrEqual(CARD_OPACITY_READABLE.light);
  });

  test("a see-through panel with no veil at all is called hard to read", () => {
    expect(panelReadable(0, 30)).toBe(false);
    expect(panelOpacityFloors(0)).toEqual({ dark: panelOpacityFloor("dark", 0), light: panelOpacityFloor("light", 0) });
    expect(panelReadable(0, 100)).toBe(true);
  });

  test("the floors name the weaker theme: warned when either is below", () => {
    const floors = panelOpacityFloors(0);
    const between = Math.min(floors.dark, floors.light);
    expect(panelReadable(0, between - 5)).toBe(false);
    if (floors.dark !== floors.light) expect(panelReadable(0, between)).toBe(false);
    expect(panelReadable(0, Math.max(floors.dark, floors.light))).toBe(true);
  });
});

describe("wallpaper.css keeps its promises", () => {
  /** The rules of the stylesheet, as selector → body. */
  const rules = [...wallpaperCss.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .map(m => ({ selector: m[1]!.replace(/\s+/g, " ").trim(), body: m[2]!.replace(/\s+/g, " ").trim() }));
  const rule = (needle: string) => rules.find(r => r.selector.includes(needle));

  test("panels turn see-through by redefining the surface token from its solid copy", () => {
    const scope = rules.find(r => r.selector === "[data-wallpaper]");
    expect(scope?.body).toContain("--color-gray-900: color-mix(in srgb, var(--solid-gray-900) var(--panel-opacity");
  });

  test("the page root is made transparent, and only the wrapper's direct child", () => {
    expect(rule("> .bg-gray-950")).toMatchObject({ selector: "[data-wallpaper] > .bg-gray-950" });
    expect(rule("> .bg-gray-950")!.body).toContain("background-color: transparent");
  });

  test("overlays take the solid surface and no blur back: fixed things, dialogs, menus and marked ones", () => {
    const overlay = rules.find(r => r.body.includes("--color-gray-900: var(--solid-gray-900)") && r.selector !== "[data-wallpaper]");
    expect(overlay).toBeDefined();
    for (const part of [".fixed", "dialog", '[role="dialog"]', '[role="menu"]', ".solid-surface"]) expect(overlay!.selector).toContain(part);
    expect(overlay!.body).toContain("--panel-blur: none");
  });

  test("a bar is see-through but never blurred: a backdrop filter would re-anchor the fixed menus inside it", () => {
    const blur = rules.find(r => r.body.includes("backdrop-filter"));
    expect(blur).toBeDefined();
    expect(blur!.selector).toContain(".wp-surface");
    expect(blur!.selector).not.toContain(".wp-bar");
    expect(rule(".wp-bar")!.body).toContain("background-color: var(--color-gray-900)");
  });

  test("the solid copies exist in both themes (theme.css), or the veil and the overlays would have nothing to read", () => {
    expect(themeCss.match(/--solid-gray-900:/g)).toHaveLength(2);
    expect(themeCss.match(/--solid-gray-950:/g)).toHaveLength(2);
  });

  test("nothing else in the app's stylesheet scopes itself to the wallpaper", () => {
    expect(rules.every(r => r.selector.startsWith("[data-wallpaper]"))).toBe(true);
  });
});
