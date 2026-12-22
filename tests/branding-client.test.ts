import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  BRANDING_CACHE_KEY, DEFAULT_BRANDING, fitWithin, needsRedraw, nextTabTitle, parseBranding,
  isNotOlder, readCachedBranding, sameBranding, tabTitle, titleOf, writeCachedBranding,
  type BrandingStorage,
} from "../src/public/app/lib/branding";

/** A storage that is a Map, or one that throws like a browser with site data blocked. */
function storage(initial?: string, blocked = false): BrandingStorage & { data: Map<string, string> } {
  const data = new Map<string, string>(initial === undefined ? [] : [[BRANDING_CACHE_KEY, initial]]);
  const refuse = () => { throw new Error("blocked"); };
  return {
    data,
    getItem: blocked ? refuse : key => data.get(key) ?? null,
    setItem: blocked ? refuse : (key, value) => { data.set(key, value); },
  };
}

describe("titleOf", () => {
  test("the default when blank, whitespace or not text", () => {
    for (const v of ["", "   ", null, undefined, 7, {}, []]) expect(titleOf(v)).toBe("anpan-os");
  });
  test("trims, and cuts at 60 characters rather than UTF-16 units", () => {
    expect(titleOf("  ser8  ")).toBe("ser8");
    expect(titleOf("x".repeat(80))).toBe("x".repeat(60));
    expect([...titleOf("🥐".repeat(80))]).toHaveLength(60);
  });
});

describe("tab titles", () => {
  test("a page's name goes before the brand's title", () => {
    expect(tabTitle("ser8")).toBe("ser8");
    expect(tabTitle("ser8", "Terminal")).toBe("Terminal | ser8");
  });
  test("a tab still showing the brand's title follows it; one a page named does not", () => {
    expect(nextTabTitle("anpan-os", "anpan-os", "ser8")).toBe("ser8");
    expect(nextTabTitle("Terminal | anpan-os", "anpan-os", "ser8")).toBe("Terminal | anpan-os");
  });
});

describe("parseBranding", () => {
  test("keeps what the server's own shapes allow", () => {
    expect(parseBranding({ title: "ser8", logoUrl: "/api/branding/logo?v=12", backgroundUrl: "/api/branding/background?v=12", cardOpacity: 100, cardBlur: false }))
      .toEqual({ title: "ser8", logoUrl: "/api/branding/logo?v=12", backgroundUrl: "/api/branding/background?v=12", cardOpacity: 100, cardBlur: false });
  });
  test("an address that is not the server's own image URL becomes null", () => {
    for (const bad of [
      "https://evil.example/x.png", "//evil.example/x", "/api/branding/logo", "/api/branding/logo?v=1&x=2",
      "/api/branding/background?v=1", "javascript:alert(1)", "/api/branding/logo?v=abc", 5, null,
    ]) {
      expect(parseBranding({ title: "t", logoUrl: bad, backgroundUrl: null, cardOpacity: 100, cardBlur: false })?.logoUrl).toBeNull();
    }
    // A background URL is not accepted as a logo and the other way round.
    expect(parseBranding({ logoUrl: "/api/branding/background?v=1", backgroundUrl: "/api/branding/logo?v=1", cardOpacity: 100, cardBlur: false }))
      .toEqual({ title: "anpan-os", logoUrl: null, backgroundUrl: null, cardOpacity: 100, cardBlur: false });
  });
  test("a damaged field falls back alone, and a non-object is null", () => {
    expect(parseBranding({ title: 3, logoUrl: "/api/branding/logo?v=2" }))
      .toEqual({ title: "anpan-os", logoUrl: "/api/branding/logo?v=2", backgroundUrl: null, cardOpacity: 100, cardBlur: false });
    for (const v of [null, undefined, "x", 5, [], true]) expect(parseBranding(v)).toBeNull();
  });
});

describe("the tab title follows the brand even when the browser reports it normalised", () => {
  test("a title with a double space still counts as the brand's own, which document.title reads with one", () => {
    // document.title collapses runs of ASCII whitespace and trims, so it never equals "Home  Server".
    expect(nextTabTitle("Home Server", "Home  Server", "Other")).toBe("Other");
    expect(nextTabTitle(" Home\t Server ", "Home  Server", "Other")).toBe("Other");
  });
  test("a page's own title is still left alone", () => {
    expect(nextTabTitle("Terminal | Home Server", "Home  Server", "Other")).toBe("Terminal | Home Server");
  });
  test("the Terminal page's title follows a brand change that arrives while it is open", () => {
    const previous = tabTitle("anpan-os", "Terminal");
    expect(nextTabTitle("Terminal | anpan-os", previous, tabTitle("ser8", "Terminal"))).toBe("Terminal | ser8");
  });
});

describe("answers that arrive out of order", () => {
  test("an answer is taken unless an newer one has already been", () => {
    expect(isNotOlder(5, 5)).toBe(true);
    expect(isNotOlder(6, 5)).toBe(true);
    expect(isNotOlder(4, 5)).toBe(false);
    // Nothing taken yet.
    expect(isNotOlder(1, 0)).toBe(true);
  });
});

describe("the cache", () => {
  test("round trips", () => {
    const s = storage();
    const branding = { title: "m4mini", logoUrl: "/api/branding/logo?v=9", backgroundUrl: null, cardOpacity: 100, cardBlur: false };
    writeCachedBranding(s, branding);
    expect(readCachedBranding(s)).toEqual(branding);
  });
  test("empty, bad JSON, the wrong shape and blocked storage are all the default", () => {
    for (const raw of [undefined, "", "{not json", "null", "[]", "42", '"str"']) {
      expect(readCachedBranding(storage(raw))).toEqual(DEFAULT_BRANDING);
    }
    expect(readCachedBranding(storage('{"title":"x"}', true))).toEqual(DEFAULT_BRANDING);
    expect(readCachedBranding(null)).toEqual(DEFAULT_BRANDING);
  });
  test("a half-valid copy keeps its good fields", () => {
    expect(readCachedBranding(storage('{"title":"ser8","logoUrl":"http://evil.example/a.png"}')))
      .toEqual({ title: "ser8", logoUrl: null, backgroundUrl: null, cardOpacity: 100, cardBlur: false });
  });
  test("writing to blocked or missing storage does not throw", () => {
    expect(() => writeCachedBranding(storage(undefined, true), DEFAULT_BRANDING)).not.toThrow();
    expect(() => writeCachedBranding(null, DEFAULT_BRANDING)).not.toThrow();
  });
  test("sameBranding compares every field", () => {
    const a = { title: "a", logoUrl: null, backgroundUrl: null, cardOpacity: 100, cardBlur: false };
    expect(sameBranding(a, { ...a })).toBe(true);
    expect(sameBranding(a, { ...a, title: "b" })).toBe(false);
    expect(sameBranding(a, { ...a, logoUrl: "/api/branding/logo?v=1" })).toBe(false);
    expect(sameBranding(a, { ...a, backgroundUrl: "/api/branding/background?v=1", cardOpacity: 100, cardBlur: false })).toBe(false);
  });
});

describe("fitWithin", () => {
  test("a larger image is scaled so its longer side is the limit, keeping its shape", () => {
    expect(fitWithin(4000, 3000, 1920)).toEqual({ width: 1920, height: 1440 });
    expect(fitWithin(3000, 4000, 1920)).toEqual({ width: 1440, height: 1920 });
    expect(fitWithin(6000, 6000, 512)).toEqual({ width: 512, height: 512 });
  });
  test("an image within the limit is not enlarged or changed", () => {
    expect(fitWithin(1920, 1080, 1920)).toEqual({ width: 1920, height: 1080 });
    expect(fitWithin(100, 50, 512)).toEqual({ width: 100, height: 50 });
  });
  test("a thin image keeps at least one pixel", () => {
    expect(fitWithin(10000, 1, 1920)).toEqual({ width: 1920, height: 1 });
  });
  test("rounds to whole pixels", () => {
    expect(fitWithin(1921, 1081, 1920)).toEqual({ width: 1920, height: 1080 });
  });
  test("nonsense sizes are null", () => {
    for (const [w, h, m] of [[0, 10, 100], [10, 0, 100], [-1, 5, 100], [NaN, 5, 100], [5, 5, 0], [Infinity, 5, 10]] as const) {
      expect(fitWithin(w, h, m)).toBeNull();
    }
  });
  test("needsRedraw: too wide, or too heavy, but not both small", () => {
    expect(needsRedraw(1920, 1080, 500_000, 1920, 1_000_000)).toBe(false);
    expect(needsRedraw(1921, 100, 1000, 1920, 1_000_000)).toBe(true);
    expect(needsRedraw(100, 100, 1_000_001, 1920, 1_000_000)).toBe(true);
  });
});

const html = await Bun.file(join(import.meta.dir, "../src/public/index.html")).text();
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]!);

describe("index.html's inline script and titleOf agree", () => {
  // The script runs before the first paint, where the app's modules cannot, so it carries a
  // copy of the rule. Run the real script against a fake page and compare.
  function titleAfter(cache: string | null | "throws"): string {
    const doc = {
      title: "anpan-os",
      documentElement: { setAttribute() {} },
      querySelector: () => ({ setAttribute() {} }),
    };
    const store = {
      getItem: (key: string) => {
        if (cache === "throws") throw new Error("blocked");
        return key === BRANDING_CACHE_KEY ? cache : null;
      },
    };
    for (const code of scripts) new Function("document", "localStorage", "matchMedia", code)(doc, store, () => ({ matches: true }));
    return doc.title;
  }

  test("there is a script that reads the same key", () => {
    expect(scripts.some(s => s.includes(`"${BRANDING_CACHE_KEY}"`))).toBe(true);
  });

  test.each([
    JSON.stringify({ title: "ser8", logoUrl: null, backgroundUrl: null, cardOpacity: 100, cardBlur: false }),
    JSON.stringify({ title: "  m4mini  " }),
    JSON.stringify({ title: "x".repeat(90) }),
    JSON.stringify({ title: "🥐".repeat(70) }),
    JSON.stringify({ title: "" }),
    JSON.stringify({ title: "   " }),
    JSON.stringify({ title: 5 }),
    JSON.stringify({}),
    "null", "[]", "{not json", null, "throws",
  ] as Array<string | null>)("cache %p", cache => {
    const expected = cache === "throws" || cache === null ? "anpan-os" : titleOf(readCachedBranding(storage(cache)).title);
    expect(titleAfter(cache === "throws" ? "throws" : cache)).toBe(expected);
  });
});
