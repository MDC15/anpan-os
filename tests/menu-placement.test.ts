import { test, expect, describe } from "bun:test";
import { EDGE, GAP, placeAtPoint, placeMenu, placeSubmenu } from "../src/public/app/lib/menu-placement";

/**
 * Where a tile's ⋮ menu opens. The menu is wider than the narrowest tile, so right-aligned
 * inside the tile it started left of the grid in the first column and was cut off there.
 */

const viewport = { width: 1280, height: 800 };
const menu = { width: 240, height: 300 };
/** A ⋮ button: 24 px square with its right edge at `right` and its top at `top`. */
const button = (right: number, top: number) => ({ top, right, bottom: top + 24 });

describe("placeMenu", () => {
  test("lines up with the button's right edge and opens below it", () => {
    expect(placeMenu(button(900, 100), menu, viewport)).toEqual({ left: 660, top: 124 + GAP });
  });

  test("a button nearer the left edge than the menu is wide pushes the menu back on screen", () => {
    // A 160 px tile at x = 0: right-aligned, the 240 px menu would start at x = -80.
    expect(placeMenu(button(160, 100), menu, viewport).left).toBe(EDGE);
  });

  test("never runs off the right edge", () => {
    expect(placeMenu(button(1300, 100), menu, viewport).left).toBe(viewport.width - menu.width - EDGE);
  });

  test("opens above the button when there is no room below", () => {
    expect(placeMenu(button(900, 700), menu, viewport).top).toBe(700 - GAP - menu.height);
  });

  test("with room neither below nor above, stays on screen as low as it can", () => {
    const tall = { width: 240, height: 600 };
    expect(placeMenu(button(900, 400), tall, viewport).top).toBe(viewport.height - tall.height - EDGE);
  });

  test("a menu taller than the window starts at the top edge, not above it", () => {
    expect(placeMenu(button(900, 400), { width: 240, height: 2000 }, viewport).top).toBe(EDGE);
  });
});

describe("placeAtPoint (a context menu at the pointer)", () => {
  const ctx = { width: 180, height: 260 };

  test("opens with its corner at the pointer when it fits", () => {
    expect(placeAtPoint({ x: 100, y: 120 }, ctx, viewport)).toEqual({ left: 100, top: 120, maxHeight: 800 - 120 - EDGE });
  });

  test("flips left of the pointer near the right edge, and above it near the bottom", () => {
    const p = placeAtPoint({ x: 1200, y: 700 }, ctx, viewport);
    expect(p.left).toBe(1200 - 180);
    expect(p.top).toBe(700 - 260);
  });

  test("never leaves the window; a menu taller than it scrolls from the top", () => {
    const tall = placeAtPoint({ x: 5, y: 300 }, { width: 180, height: 2000 }, viewport);
    expect(tall.left).toBe(EDGE);
    expect(tall.top).toBe(EDGE);
    expect(tall.maxHeight).toBe(800 - 2 * EDGE);
  });
});

describe("placeSubmenu", () => {
  const sub = { width: 200, height: 120 };
  const item = (left: number, right: number, top: number) => ({ left, right, top });

  test("opens to the right of its item, its first item level with it", () => {
    expect(placeSubmenu(item(100, 280, 200), sub, viewport)).toEqual({ left: 280, top: 196, side: "right" });
  });

  test("flips to the left near the right edge", () => {
    expect(placeSubmenu(item(1000, 1180, 200), sub, viewport)).toEqual({ left: 800, top: 196, side: "left" });
  });

  test("with room on neither side (a phone), it overlaps the menu, on screen", () => {
    const phone = { width: 375, height: 700 };
    const p = placeSubmenu(item(100, 300, 200), sub, phone);
    expect(p.left).toBe(375 - 200 - EDGE);
    expect(p.left).toBeGreaterThanOrEqual(EDGE);
  });

  test("is pushed up to fit above the bottom", () => {
    expect(placeSubmenu(item(100, 280, 760), sub, viewport).top).toBe(800 - 120 - EDGE);
  });
});
