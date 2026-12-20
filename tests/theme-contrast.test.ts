import { describe, expect, test } from "bun:test";
import { color, contrast, themes, type Theme } from "./theme-colors";

/** Page, card and control backgrounds: what ordinary text sits on. */
const SURFACES = ["--color-gray-950", "--color-gray-900", "--color-gray-800"];
/** Primary first, faintest last. */
const GRAY_INKS = ["--ink-white", "--ink-gray-100", "--ink-gray-200", "--ink-gray-300", "--ink-gray-400", "--ink-gray-500", "--ink-gray-600", "--ink-gray-700"];

describe.each(["dark", "light"] as Theme[])("%s theme", theme => {
  const accents = [...themes[theme].keys()].filter(k => k.startsWith("--ink-") && !/gray|white/.test(k));

  test("every text color meets WCAG AA on every surface", () => {
    const failures: string[] = [];
    for (const ink of [...GRAY_INKS, ...accents]) {
      for (const surface of SURFACES) {
        const ratio = contrast(color(theme, ink), color(theme, surface));
        if (ratio < 4.5) failures.push(`${ink} on ${surface}: ${ratio.toFixed(2)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  test("the grays keep their order, so secondary text still reads as secondary", () => {
    const ratios = GRAY_INKS.map(ink => contrast(color(theme, ink), color(theme, "--color-gray-950")));
    for (let i = 1; i < ratios.length; i++) expect(ratios[i]!).toBeLessThanOrEqual(ratios[i - 1]! + 0.01);
    // Primary stands well apart from the faintest.
    expect(ratios[0]! / ratios.at(-1)!).toBeGreaterThan(2);
  });
});

test("a light switch's white thumb stands out from its track, on and off", () => {
  const blue = color("light", "--color-blue-600");
  for (const track of [color("light", "--switch-off"), color("light", "--switch-on"), blue]) {
    // WCAG 1.4.11: 3:1 for a control's parts, here the thumb and the track on a white card.
    expect(contrast("#ffffff", track)).toBeGreaterThanOrEqual(3);
  }
});

test("dark states every variable light does, so a dark part of a light page is fully dark", () => {
  expect([...themes.light.keys()].filter(k => !themes.dark.has(k))).toEqual([]);
});
