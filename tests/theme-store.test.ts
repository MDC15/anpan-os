import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  THEME_COLORS, THEME_STORAGE_KEY, readChoice, resolveTheme, useThemeStore,
  type ResolvedTheme, type ThemeEnvironment,
} from "../src/public/app/stores/themeStore";

/** A browser small enough to steer: its system preference, storage and other tabs. */
function fakeBrowser(options: { prefersDark?: boolean; stored?: string; blocked?: boolean } = {}) {
  const data = new Map<string, string>(options.stored ? [[THEME_STORAGE_KEY, options.stored]] : []);
  const mediaListeners = new Set<() => void>();
  const storageListeners = new Set<(key: string | null) => void>();
  const blocked = () => { throw new Error("blocked"); };
  let prefersDark = options.prefersDark ?? true;
  const applied: ResolvedTheme[] = [];

  const environment: ThemeEnvironment = {
    storage: options.blocked
      ? { getItem: blocked, setItem: blocked, removeItem: blocked }
      : {
          getItem: key => data.get(key) ?? null,
          setItem: (key, value) => { data.set(key, value); },
          removeItem: key => { data.delete(key); },
        },
    media: {
      get matches() { return prefersDark; },
      addEventListener: (_type, listener) => { mediaListeners.add(listener); },
      removeEventListener: (_type, listener) => { mediaListeners.delete(listener); },
    },
    apply: theme => { applied.push(theme); },
    onStorage: listener => {
      storageListeners.add(listener);
      return () => { storageListeners.delete(listener); };
    },
  };

  return {
    environment, data, mediaListeners, storageListeners,
    shown: () => applied.at(-1),
    systemTurns(theme: ResolvedTheme) { prefersDark = theme === "dark"; mediaListeners.forEach(l => l()); },
    otherTab(value: string | null) {
      if (value === null) data.delete(THEME_STORAGE_KEY); else data.set(THEME_STORAGE_KEY, value);
      storageListeners.forEach(l => l(THEME_STORAGE_KEY));
    },
  };
}

let stop = () => {};
afterEach(() => stop());
const start = (browser: ReturnType<typeof fakeBrowser>) => { stop = useThemeStore.getState().init(browser.environment); };
const state = () => useThemeStore.getState();

describe("theme store", () => {
  test("system follows what the system prefers", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
  });

  test("starts on system with nothing stored, and on anything unreadable", () => {
    expect(readChoice(fakeBrowser().environment.storage)).toBe("system");
    expect(readChoice(fakeBrowser({ stored: "sepia" }).environment.storage)).toBe("system");
    expect(readChoice(fakeBrowser({ blocked: true }).environment.storage)).toBe("system");
    expect(readChoice(null)).toBe("system");
  });

  test("applies the stored choice over the system", () => {
    const browser = fakeBrowser({ prefersDark: true, stored: "light" });
    start(browser);
    expect([state().choice, state().resolved, browser.shown()]).toEqual(["light", "light", "light"]);
  });

  test("a choice is remembered, and choosing system forgets it", () => {
    const browser = fakeBrowser({ prefersDark: false });
    start(browser);
    state().setChoice("dark");
    expect(browser.data.get(THEME_STORAGE_KEY)).toBe("dark");
    expect(browser.shown()).toBe("dark");

    state().setChoice("system");
    expect(browser.data.has(THEME_STORAGE_KEY)).toBe(false);
    expect(browser.shown()).toBe("light");
  });

  test("on system it follows the system live; a fixed choice stays put", () => {
    const browser = fakeBrowser({ prefersDark: true });
    start(browser);
    browser.systemTurns("light");
    expect([state().resolved, browser.shown()]).toEqual(["light", "light"]);
    browser.systemTurns("dark");
    expect(browser.shown()).toBe("dark");

    state().setChoice("light");
    browser.systemTurns("dark");
    expect([state().resolved, browser.shown()]).toEqual(["light", "light"]);
  });

  test("follows a change made in another tab", () => {
    const browser = fakeBrowser({ prefersDark: true });
    start(browser);
    browser.otherTab("light");
    expect([state().choice, browser.shown()]).toEqual(["light", "light"]);
    browser.otherTab(null);
    expect([state().choice, browser.shown()]).toEqual(["system", "dark"]);
  });

  test("still switches where storage is blocked", () => {
    const browser = fakeBrowser({ prefersDark: true, blocked: true });
    start(browser);
    state().setChoice("light");
    expect([state().resolved, browser.shown()]).toEqual(["light", "light"]);
  });

  test("stops listening when asked", () => {
    const browser = fakeBrowser();
    useThemeStore.getState().init(browser.environment)();
    expect(browser.mediaListeners.size + browser.storageListeners.size).toBe(0);
  });
});

describe("the script in index.html, which runs before the first paint", async () => {
  const html = await Bun.file(join(import.meta.dir, "../src/public/index.html")).text();
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;

  test.each([
    [undefined, true], [undefined, false], ["light", true], ["dark", false], ["sepia", false], ["system", true],
  ] as [string | undefined, boolean][])("stored %p, system dark %p: draws what the store would", (stored, prefersDark) => {
    const set: Record<string, string> = {};
    const element = (name: string) => ({ setAttribute: (_: string, value: string) => { set[name] = value; } });
    new Function("localStorage", "matchMedia", "document", script)(
      { getItem: (key: string) => (key === THEME_STORAGE_KEY ? stored ?? null : null) },
      () => ({ matches: prefersDark }),
      {
        documentElement: element("root"),
        querySelector: (selector: string) => element(selector.includes("theme-color") ? "themeColor" : "scheme"),
      },
    );

    const expected = resolveTheme(readChoice(fakeBrowser({ stored }).environment.storage), prefersDark);
    expect(set).toEqual({ root: expected, scheme: expected, themeColor: THEME_COLORS[expected] });
  });

  test("survives blocked storage", () => {
    const set: string[] = [];
    const element = { setAttribute: (_: string, value: string) => { set.push(value); } };
    new Function("localStorage", "matchMedia", "document", script)(
      { getItem: () => { throw new Error("blocked"); } },
      () => ({ matches: false }),
      { documentElement: element, querySelector: () => element },
    );
    expect(set[0]).toBe("light");
  });
});
