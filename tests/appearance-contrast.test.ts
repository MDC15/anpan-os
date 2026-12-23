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
 * white. Text is every ink the pages put on a panel: `text-white` (the strongest) down to
 * `text-gray-600` (the weakest real text; App Store taglines are `text-gray-500`). The floor is the
 * strongest requirement of them all, so a weaker ink raises it.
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

/** Every ink small text sits in on a panel, strongest first; the palette in the code lists the same, in this order. */
const INKS = ["--ink-white", "--ink-gray-400", "--ink-gray-500", "--ink-gray-600"];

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
    expect(palette.inks).toHaveLength(INKS.length);
    INKS.forEach((ink, i) => expect(near(palette.inks[i]!, color(theme, ink))).toBe(true));
  });

  test("the weaker inks really lower the floor: the old two-ink judgement was too generous at the defaults' neighbourhood", () => {
    // At veil 45 and 60 % panels, gray-500 (App Store taglines) is below AA in both themes' worst case.
    expect(worst(theme, VEIL_DEFAULT, 60)).toBeLessThan(4.5);
    expect(panelOpacityFloor(theme, VEIL_DEFAULT)).toBeGreaterThan(60);
    expect(panelReadable(VEIL_DEFAULT, 60)).toBe(false);
  });

  test.each(INKS.slice(2))("%s alone meets AA at the floor, at every veil", ink => {
    for (let veil = VEIL_MIN; veil <= VEIL_MAX; veil += 5) {
      const floor = panelOpacityFloor(theme, veil);
      for (const picture of ["#000000", "#ffffff"]) {
        expect(contrast(color(theme, ink), panel(theme, picture, veil, floor))).toBeGreaterThanOrEqual(4.5);
      }
    }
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
  test("the default panel opacity is readable at the default veil and at every stronger one, with every ink", () => {
    for (let veil = VEIL_DEFAULT; veil <= VEIL_MAX; veil += 5) {
      for (const theme of themes) {
        expect(PANEL_OPACITY_DEFAULT).toBeGreaterThanOrEqual(panelOpacityFloor(theme, veil));
        expect(worst(theme, veil, PANEL_OPACITY_DEFAULT)).toBeGreaterThanOrEqual(4.5);
      }
      expect(panelReadable(veil, PANEL_OPACITY_DEFAULT)).toBe(true);
    }
  });

  test("a weaker veil than the default needs more opacity than the default, and the warning says so truthfully", () => {
    // The weakest ink is judged, so with the veil taken down the default panel is honestly below AA somewhere.
    expect(panelReadable(VEIL_MIN, PANEL_OPACITY_DEFAULT)).toBe(false);
    for (const theme of themes) expect(worst(theme, VEIL_MIN, PANEL_OPACITY_DEFAULT)).toBeLessThan(4.5);
  });

  test("the default veil and opacity together meet AA in both themes", () => {
    for (const theme of themes) expect(worst(theme, VEIL_DEFAULT, PANEL_OPACITY_DEFAULT)).toBeGreaterThanOrEqual(4.5);
  });

  test("with no veil the floors are at least the login card's: the same worst case, with weaker inks on top", () => {
    // The card judges two inks; the app's panels carry weaker ones too, so they are never judged more kindly.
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

describe("the inks the pages use are the inks judged", () => {
  /** `text-gray-N` steps used anywhere under the wallpaper's three pages, with the shared components. */
  async function stepsUsed(): Promise<Set<number>> {
    const root = join(import.meta.dir, "../src/public/app");
    const steps = new Set<number>();
    for (const pattern of ["pages/HomePage.tsx", "pages/FilesPage.tsx", "pages/home/**/*.tsx", "pages/files/**/*.tsx", "pages/store/**/*.tsx", "components/**/*.tsx"]) {
      for await (const file of new Bun.Glob(pattern).scan({ cwd: root })) {
        const source = await Bun.file(join(root, file)).text();
        for (const m of source.matchAll(/(?<![\w-])text-gray-(\d+)(?![\w-])/g)) steps.add(Number(m[1]));
      }
    }
    return steps;
  }

  /** 800 is a separator and 950 is dark text on a bright fill: neither is text read on a panel. 700 is judged below, use by use. */
  const NOT_READ_ON_PANELS = new Set([800, 950]);

  test("every grey that is real text on a panel is in the palette, so a new weaker one cannot slip past the floor", async () => {
    const used = [...await stepsUsed()].sort((a, b) => a - b);
    expect(used).toContain(500);
    expect(used).toContain(600);
    for (const step of used) {
      if (NOT_READ_ON_PANELS.has(step) || step === 700 || step <= 300) continue;
      expect(INKS).toContain(`--ink-gray-${step}`);
    }
    // Nothing new outside what was weighed: a step that is neither judged nor known to be decoration needs a decision.
    for (const step of used) expect([50, 100, 200, 300, 400, 500, 600, 700, 800, 950]).toContain(step);
  });

  test("gray-700 is only ever decoration outside the dialogs, which are solid: a label or a hint that is read uses a judged ink", async () => {
    const root = join(import.meta.dir, "../src/public/app");
    const found: Record<string, number> = {};
    for (const pattern of ["pages/HomePage.tsx", "pages/FilesPage.tsx", "pages/home/**/*.tsx", "pages/files/**/*.tsx", "pages/store/**/*.tsx", "components/**/*.tsx"]) {
      for await (const file of new Bun.Glob(pattern).scan({ cwd: root })) {
        // Dialogs, and the guided forms inside them, are solid surfaces: nothing there is read through the picture.
        if (/Dialog\.tsx$|\/guided\//.test(file)) continue;
        const count = [...(await Bun.file(join(root, file)).text()).matchAll(/(?<![\w-])text-gray-700(?![\w-])/g)].length;
        if (count > 0) found[file] = count;
      }
    }
    // The top bar's "·" between two facts, a tile's drag handle, and a cover-art placeholder icon (aria-hidden).
    expect(found).toEqual({ "pages/home/TopBar.tsx": 1, "pages/home/StackTile.tsx": 1, "pages/files/AudioMetaPanel.tsx": 1 });
  });

  test("the greyer an ink, the lower its contrast: the last of the palette is the weakest", () => {
    for (const theme of themes) {
      const ratios = INKS.map(ink => contrast(color(theme, ink), color(theme, "--color-gray-900")));
      expect([...ratios].sort((a, b) => b - a)).toEqual(ratios);
    }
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
