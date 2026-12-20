import { create } from "zustand";

/** What the user picked. "system" follows the operating system's light or dark setting. */
export type ThemeChoice = "system" | "light" | "dark";
/** What the page is drawn in. */
export type ResolvedTheme = "light" | "dark";

/** localStorage key. No entry means "system". The inline script in index.html reads it too. */
export const THEME_STORAGE_KEY = "anpan-theme";

/** The page background of each theme, for the browser's own chrome (`<meta name="theme-color">`). */
export const THEME_COLORS: Record<ResolvedTheme, string> = { light: "#f3f4f6", dark: "#030712" };

/** Everything the theme needs from the browser, so tests can stand in for it. */
export interface ThemeEnvironment {
  /** Null where the browser refuses access to storage: the choice then lasts until reload. */
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  /** `(prefers-color-scheme: dark)`. */
  media: {
    readonly matches: boolean;
    addEventListener(type: "change", listener: () => void): void;
    removeEventListener(type: "change", listener: () => void): void;
  };
  /** Draws the page in a theme. */
  apply(theme: ResolvedTheme): void;
  /** Calls `listener` when another tab changes what is stored; returns the way to stop. */
  onStorage(listener: (key: string | null) => void): () => void;
}

/** The theme a choice amounts to, given what the system prefers. */
export function resolveTheme(choice: ThemeChoice, prefersDark: boolean): ResolvedTheme {
  if (choice !== "system") return choice;
  return prefersDark ? "dark" : "light";
}

/** The stored choice; anything missing, unknown or unreadable is "system". */
export function readChoice(storage: ThemeEnvironment["storage"]): ThemeChoice {
  try {
    const stored = storage?.getItem(THEME_STORAGE_KEY);
    return stored === "light" || stored === "dark" ? stored : "system";
  } catch {
    return "system";
  }
}

function writeChoice(storage: ThemeEnvironment["storage"], choice: ThemeChoice): void {
  try {
    if (choice === "system") storage?.removeItem(THEME_STORAGE_KEY);
    else storage?.setItem(THEME_STORAGE_KEY, choice);
  } catch {
    // Storage is full or blocked: the theme still changes, it is only not remembered.
  }
}

/** The real browser. */
function browserEnvironment(): ThemeEnvironment {
  let storage: Storage | null = null;
  try {
    storage = window.localStorage;
  } catch {
    // Site data is blocked: reading the property itself throws.
  }
  return {
    storage,
    media: window.matchMedia("(prefers-color-scheme: dark)"),
    apply(theme) {
      // theme.css keys every color, and `color-scheme` for native controls, off this.
      document.documentElement.dataset.theme = theme;
      document.querySelector('meta[name="color-scheme"]')?.setAttribute("content", theme);
      document.querySelector('meta[name="theme-color"]')?.setAttribute("content", THEME_COLORS[theme]);
    },
    onStorage(listener) {
      const handler = (e: StorageEvent) => listener(e.key);
      window.addEventListener("storage", handler);
      return () => window.removeEventListener("storage", handler);
    },
  };
}

interface ThemeStore {
  choice: ThemeChoice;
  resolved: ResolvedTheme;
  setChoice: (choice: ThemeChoice) => void;
  /**
   * Applies the stored choice and keeps following the system and other tabs.
   * @returns Stops following.
   */
  init: (environment?: ThemeEnvironment) => () => void;
}

let environment: ThemeEnvironment | null = null;

export const useThemeStore = create<ThemeStore>((set, get) => {
  const show = (choice: ThemeChoice) => {
    if (!environment) return;
    const resolved = resolveTheme(choice, environment.media.matches);
    environment.apply(resolved);
    set({ choice, resolved });
  };

  return {
    choice: "system",
    resolved: "dark",

    setChoice(choice) {
      writeChoice(environment?.storage ?? null, choice);
      show(choice);
    },

    init(next = browserEnvironment()) {
      environment = next;
      show(readChoice(next.storage));

      const systemChanged = () => show(get().choice);
      next.media.addEventListener("change", systemChanged);
      // A null key is another tab clearing all of storage.
      const stopStorage = next.onStorage(key => {
        if (key === THEME_STORAGE_KEY || key === null) show(readChoice(next.storage));
      });

      return () => {
        next.media.removeEventListener("change", systemChanged);
        stopStorage();
      };
    },
  };
});

/** The Monaco editor theme matching the page's. */
export function useMonacoTheme(): "vs" | "vs-dark" {
  return useThemeStore(s => (s.resolved === "light" ? "vs" : "vs-dark"));
}
