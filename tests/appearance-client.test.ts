import { describe, expect, test } from "bun:test";
import {
  APPEARANCE_CACHE_KEY, DEFAULT_APPEARANCE, parseAppearance, previewAppearance, readCachedAppearance,
  previewShowsWallpaper, sameAppearance, wallpaperPageOf, wallpaperShown, writeCachedAppearance,
  type Appearance, type AppearanceStorage,
} from "../src/public/app/lib/appearance";
import { defaultAppearance } from "../src/lib/appearance";
import {
  APPEARANCE_PAGES, PANEL_BLUR_DEFAULT, PANEL_OPACITY_DEFAULT, VEIL_DEFAULT, WALLPAPER_URL_RE,
} from "../src/constants/appearance";

/**
 * The browser's side of the app's wallpaper: reading the server's answer (and a cached copy of
 * it) without trusting it, which pages show the picture, and what the settings page's preview
 * draws from saved values and unsaved changes. Pure logic; no DOM.
 */

/** A storage that is a Map, or one that throws like a browser with site data blocked. */
function storage(initial?: string, blocked = false): AppearanceStorage & { data: Map<string, string> } {
  const data = new Map<string, string>(initial === undefined ? [] : [[APPEARANCE_CACHE_KEY, initial]]);
  const refuse = () => { throw new Error("blocked"); };
  return {
    data,
    getItem: blocked ? refuse : key => data.get(key) ?? null,
    setItem: blocked ? refuse : (key, value) => { data.set(key, value); },
  };
}

const WITH_PICTURE: Appearance = { ...DEFAULT_APPEARANCE, wallpaperUrl: "/api/appearance/wallpaper?v=12", version: 12 };

describe("the defaults", () => {
  test("no wallpaper, every page on, a veil, and panels that are safe to read", () => {
    expect(DEFAULT_APPEARANCE).toEqual({
      wallpaperUrl: null, pages: { home: true, files: true, store: true },
      veil: VEIL_DEFAULT, panelOpacity: PANEL_OPACITY_DEFAULT, panelBlur: PANEL_BLUR_DEFAULT, version: 0,
    });
    expect(PANEL_BLUR_DEFAULT).toBe(true);
  });

  test("are the server's own defaults, so a read that fails and a record never saved look alike", () => {
    const server = defaultAppearance();
    expect(DEFAULT_APPEARANCE).toEqual({
      wallpaperUrl: null, pages: server.pages, veil: server.veil, panelOpacity: server.panelOpacity, panelBlur: server.panelBlur, version: 0,
    });
  });
});

describe("parseAppearance", () => {
  test("keeps what the server's own shapes allow", () => {
    const answer = { wallpaperUrl: "/api/appearance/wallpaper?v=99", pages: { home: false, files: true, store: false }, veil: 80, panelOpacity: 0, panelBlur: false, version: 5 };
    expect(parseAppearance(answer)).toEqual(answer);
  });

  test("an address that is not the server's own picture URL becomes null", () => {
    for (const bad of [
      "https://evil.example/x.png", "//evil.example/x", "/api/appearance/wallpaper", "/api/appearance/wallpaper?v=1&x=2",
      "/api/branding/background?v=1", "/api/appearance/wallpaper?v=abc", "javascript:alert(1)", 5, null, undefined,
    ]) {
      expect(parseAppearance({ ...WITH_PICTURE, wallpaperUrl: bad })?.wallpaperUrl).toBeNull();
    }
    expect(WALLPAPER_URL_RE.test("/api/appearance/wallpaper?v=3")).toBe(true);
  });

  test("a damaged field falls back alone, and a non-object is null", () => {
    expect(parseAppearance({ veil: 99, panelOpacity: 2.5, panelBlur: "yes", pages: { home: false, files: "no" }, version: -1, wallpaperUrl: "/api/appearance/wallpaper?v=2" }))
      .toEqual({ wallpaperUrl: "/api/appearance/wallpaper?v=2", pages: { home: false, files: true, store: true }, veil: VEIL_DEFAULT, panelOpacity: PANEL_OPACITY_DEFAULT, panelBlur: true, version: 0 });
    for (const bad of [null, undefined, 7, "x", true, [1, 2]]) expect(parseAppearance(bad)).toBeNull();
    expect(parseAppearance({})).toEqual(DEFAULT_APPEARANCE);
    expect(parseAppearance({ pages: "all" })?.pages).toEqual({ home: true, files: true, store: true });
  });

  test("never aliases the defaults' own pages object", () => {
    const parsed = parseAppearance({})!;
    expect(parsed.pages).not.toBe(DEFAULT_APPEARANCE.pages);
  });
});

describe("the cache", () => {
  test("round-trips what the server said", () => {
    const store = storage();
    writeCachedAppearance(store, WITH_PICTURE);
    expect(readCachedAppearance(store)).toEqual(WITH_PICTURE);
  });

  test("anything missing, unreadable or not JSON is the default: no wallpaper", () => {
    expect(readCachedAppearance(storage())).toEqual(DEFAULT_APPEARANCE);
    expect(readCachedAppearance(storage("{nope"))).toEqual(DEFAULT_APPEARANCE);
    expect(readCachedAppearance(storage("[1]"))).toEqual(DEFAULT_APPEARANCE);
    expect(readCachedAppearance(storage("", false))).toEqual(DEFAULT_APPEARANCE);
    expect(readCachedAppearance(null)).toEqual(DEFAULT_APPEARANCE);
  });

  test("a planted address in the cache is not loaded", () => {
    const planted = JSON.stringify({ ...WITH_PICTURE, wallpaperUrl: "https://evil.example/track.png" });
    expect(readCachedAppearance(storage(planted)).wallpaperUrl).toBeNull();
  });

  test("storage that is blocked or full is not an error", () => {
    expect(readCachedAppearance(storage(undefined, true))).toEqual(DEFAULT_APPEARANCE);
    expect(() => writeCachedAppearance(storage(undefined, true), WITH_PICTURE)).not.toThrow();
  });
});

describe("which pages show the wallpaper", () => {
  test("Home, Files and the App Store do, under any path they own", () => {
    expect(wallpaperPageOf("/")).toBe("home");
    expect(wallpaperPageOf("")).toBe("home");
    expect(wallpaperPageOf("/files")).toBe("files");
    expect(wallpaperPageOf("/files/photos/2026")).toBe("files");
    expect(wallpaperPageOf("/files?path=/srv")).toBe("files");
    expect(wallpaperPageOf("/store")).toBe("store");
    expect(wallpaperPageOf("/store/apps/42")).toBe("store");
    expect(wallpaperPageOf("/#top")).toBe("home");
  });

  test("Settings, Account, the Terminal, Backups and the Music redirect do not", () => {
    for (const path of ["/settings", "/settings/appearance/main-app", "/account", "/account/security", "/terminal", "/backups", "/music", "/something-else"]) {
      expect(wallpaperPageOf(path)).toBeNull();
    }
  });

  test("needs a picture and the page's own switch", () => {
    const off = { ...WITH_PICTURE, pages: { home: true, files: false, store: true } };
    expect(wallpaperShown(WITH_PICTURE, "/")).toBe(true);
    expect(wallpaperShown(WITH_PICTURE, "/files")).toBe(true);
    expect(wallpaperShown(WITH_PICTURE, "/store")).toBe(true);
    expect(wallpaperShown(off, "/files/x")).toBe(false);
    expect(wallpaperShown(off, "/")).toBe(true);
    expect(wallpaperShown(DEFAULT_APPEARANCE, "/")).toBe(false);
    expect(wallpaperShown(WITH_PICTURE, "/settings")).toBe(false);
    expect(wallpaperShown(WITH_PICTURE, "/account")).toBe(false);
    expect(wallpaperShown({ ...WITH_PICTURE, pages: { home: false, files: false, store: false } }, "/")).toBe(false);
  });

  test("the preview draws the wallpaper only while Home's own switch is on and a picture is set (it sketches Home)", () => {
    const pages = (home: boolean, files: boolean, store: boolean) => ({ ...WITH_PICTURE, pages: { home, files, store } });
    expect(previewShowsWallpaper(WITH_PICTURE)).toBe(true);
    expect(previewShowsWallpaper(pages(false, true, true))).toBe(false);
    // The other pages' switches do not matter to a sketch of Home.
    expect(previewShowsWallpaper(pages(true, false, false))).toBe(true);
    expect(previewShowsWallpaper(DEFAULT_APPEARANCE)).toBe(false);
    // What the page holds before saving counts: a draft that switches Home off.
    expect(previewShowsWallpaper(previewAppearance(WITH_PICTURE, { pages: { home: false, files: true, store: true } }))).toBe(false);
    // And it agrees with the real page at "/".
    for (const draft of [pages(true, true, true), pages(false, true, true), DEFAULT_APPEARANCE]) {
      expect(previewShowsWallpaper(draft)).toBe(wallpaperShown(draft, "/"));
    }
  });

  test("every page that can show it has a path that does", () => {
    const paths = { home: "/", files: "/files", store: "/store" } as const;
    for (const page of APPEARANCE_PAGES) expect(wallpaperPageOf(paths[page])).toBe(page);
  });
});

describe("the preview merges saved values with unsaved ones", () => {
  test("nothing changed shows what is saved", () => {
    expect(previewAppearance(WITH_PICTURE, {})).toEqual(WITH_PICTURE);
  });

  test("a picture chosen but not uploaded replaces the saved one; none leaves it", () => {
    expect(previewAppearance(WITH_PICTURE, { wallpaperUrl: "blob:http://x/1" }).wallpaperUrl).toBe("blob:http://x/1");
    expect(previewAppearance(WITH_PICTURE, { wallpaperUrl: null }).wallpaperUrl).toBe(WITH_PICTURE.wallpaperUrl);
    expect(previewAppearance(DEFAULT_APPEARANCE, { wallpaperUrl: "blob:http://x/1" }).wallpaperUrl).toBe("blob:http://x/1");
    // A removed picture is none, and nothing pending leaves it so.
    expect(previewAppearance(DEFAULT_APPEARANCE, { wallpaperUrl: null }).wallpaperUrl).toBeNull();
  });

  test("the sliders, the blur and the switches show as they stand", () => {
    const shown = previewAppearance(WITH_PICTURE, { veil: 10, panelOpacity: 35, panelBlur: false, pages: { home: false, files: true, store: false } });
    expect(shown).toMatchObject({ veil: 10, panelOpacity: 35, panelBlur: false, pages: { home: false, files: true, store: false } });
    // Zero is a value, not "unset".
    expect(previewAppearance(WITH_PICTURE, { veil: 0, panelOpacity: 0, panelBlur: false })).toMatchObject({ veil: 0, panelOpacity: 0, panelBlur: false });
  });

  test("a value the server would refuse is ignored", () => {
    expect(previewAppearance(WITH_PICTURE, { veil: 81, panelOpacity: 101 })).toMatchObject({ veil: WITH_PICTURE.veil, panelOpacity: WITH_PICTURE.panelOpacity });
    expect(previewAppearance(WITH_PICTURE, { veil: -1, panelOpacity: 2.5 })).toMatchObject({ veil: WITH_PICTURE.veil, panelOpacity: WITH_PICTURE.panelOpacity });
  });

  test("does not change what it was given", () => {
    const saved = structuredClone(WITH_PICTURE);
    previewAppearance(saved, { veil: 1, pages: { home: false, files: false, store: false } });
    expect(saved).toEqual(WITH_PICTURE);
  });
});

describe("sameAppearance", () => {
  test("compares every field, the pages and the version included", () => {
    expect(sameAppearance(WITH_PICTURE, structuredClone(WITH_PICTURE))).toBe(true);
    for (const change of [
      { wallpaperUrl: null }, { veil: 1 }, { panelOpacity: 1 }, { panelBlur: false }, { version: 13 },
      { pages: { home: true, files: true, store: false } },
    ]) expect(sameAppearance(WITH_PICTURE, { ...WITH_PICTURE, ...change })).toBe(false);
  });
});
