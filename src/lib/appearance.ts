import { rm } from "node:fs/promises";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { db } from "../db/index";
import { appSettings } from "../db/schema";
import { envConfig } from "../env-config";
import {
  APPEARANCE_PAGES, PANEL_BLUR_DEFAULT, PANEL_OPACITY_DEFAULT, VEIL_DEFAULT, WALLPAPER_MAX_BYTES,
  isPanelOpacity, isVeil, type AppearancePage, type AppearancePages,
} from "../constants/appearance";
import { writePrivateFile } from "./avatar";
import { checkImageBytes, type ImageRefusal, type BrandingImageType } from "./branding";
import { KeyedLock } from "./keyed-lock";

/**
 * How the signed-in app looks: a wallpaper behind Home, Files and the App Store, with a veil
 * over it and see-through panels on it.
 *
 * Unlike the login screen's branding (lib/branding) this is NOT public: it is served only to a
 * verified browser session (plugins/routeAppearance), and an API key can never read it.
 *
 * The record is one JSON value in app_settings, read once and cached until the next save. The
 * picture is one file under RUNTIME_CONFIG_DIR/appearance with a fixed name, so no
 * user-supplied name ever reaches a path. The data model stays open to a picture per page
 * later: the switches are already keyed by page, and a per-page picture would be another file
 * name beside this one and a map next to `wallpaper`.
 */

export interface StoredAppearance {
  /** Whether the wallpaper file is stored. Its type is sniffed from the file each time it is served. */
  wallpaper: boolean;
  /** Which pages show it. All on by default, so a picture shows everywhere once it exists. */
  pages: Record<AppearancePage, boolean>;
  /** The veil over the picture, in percent (see VEIL_*). */
  veil: number;
  /** How opaque the panels on the page are, in percent (see PANEL_OPACITY_*). */
  panelOpacity: number;
  /** Whether the picture behind a see-through panel is blurred. */
  panelBlur: boolean;
  /** Changes on every change; a page that gets two answers out of order keeps the higher. */
  version: number;
  /**
   * The `version` at which the picture last changed. The picture's URL carries this, not
   * `version`, so saving a slider does not make every browser download the picture again.
   */
  pictureVersion: number;
}

/** What a signed-in browser may learn: nothing but these fields. */
export interface AppearanceView {
  /** The versioned address of the picture, or null while there is none (or its file is gone). */
  wallpaperUrl: string | null;
  pages: AppearancePages;
  veil: number;
  panelOpacity: number;
  panelBlur: boolean;
  /** Rises with every change: a page that gets two answers out of order keeps the higher. */
  version: number;
}

const KEY = "appearance";

/** A fresh copy of the defaults: no wallpaper, every page switched on. */
export function defaultAppearance(): StoredAppearance {
  return {
    wallpaper: false,
    pages: { home: true, files: true, store: true },
    veil: VEIL_DEFAULT,
    panelOpacity: PANEL_OPACITY_DEFAULT,
    panelBlur: PANEL_BLUR_DEFAULT,
    version: 0,
    pictureVersion: 0,
  };
}

/** A version counter as stored: a positive safe integer, else 0. */
function counter(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/**
 * The stored value read field by field; anything missing or of the wrong type is its default.
 * A value that does not parse is the defaults, with a warning: the app must still work when
 * the row is damaged.
 */
export function parseAppearance(raw: string | null): StoredAppearance {
  const appearance = defaultAppearance();
  if (raw === null) return appearance;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch {
    console.warn("[appearance] the saved appearance settings are not valid JSON; using the defaults");
    return appearance;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return appearance;
  const record = parsed as Record<string, unknown>;
  appearance.wallpaper = record.wallpaper === true;
  if (typeof record.pages === "object" && record.pages !== null && !Array.isArray(record.pages)) {
    const pages = record.pages as Record<string, unknown>;
    // A switch that is not a boolean stays on: the damage must not hide the picture.
    for (const page of APPEARANCE_PAGES) {
      if (typeof pages[page] === "boolean") appearance.pages[page] = pages[page];
    }
  }
  appearance.veil = isVeil(record.veil) ? record.veil : VEIL_DEFAULT;
  appearance.panelOpacity = isPanelOpacity(record.panelOpacity) ? record.panelOpacity : PANEL_OPACITY_DEFAULT;
  appearance.panelBlur = typeof record.panelBlur === "boolean" ? record.panelBlur : PANEL_BLUR_DEFAULT;
  appearance.version = counter(record.version);
  appearance.pictureVersion = counter(record.pictureVersion);
  return appearance;
}

/** Where the picture is kept. Read on each call so tests can point RUNTIME_CONFIG_DIR elsewhere. */
function appearanceDir(): string {
  return join(envConfig.RUNTIME_CONFIG_DIR, "appearance");
}

/** The file holding the wallpaper. */
export function wallpaperPath(): string {
  return join(appearanceDir(), "wallpaper");
}

/** The URL the wallpaper is shown by, versioned so a change is a new address. */
export function wallpaperUrl(version: number): string {
  return `/api/appearance/wallpaper?v=${version}`;
}

/** Whether `bytes` may be stored as the wallpaper: PNG, JPEG or WebP by its bytes, ≤ 5 MB. */
export function checkWallpaper(bytes: Uint8Array): { ok: true; type: BrandingImageType } | { ok: false; refusal: ImageRefusal } {
  return checkImageBytes(bytes, WALLPAPER_MAX_BYTES, "wallpaper");
}

/** Changes to the record and its file happen one at a time, so the two never disagree. */
const lock = new KeyedLock();

/**
 * The saved appearance, cached, and the operations that change it. Static, like Branding:
 * there is one set per server.
 */
export class Appearance {
  private static cached: StoredAppearance | null = null;

  /** The saved appearance (defaults when none was ever saved). Callers must not mutate it. */
  static get(): StoredAppearance {
    if (!this.cached) {
      const row = db.select().from(appSettings).where(eq(appSettings.key, KEY)).get();
      this.cached = parseAppearance(row?.value ?? null);
    }
    return this.cached;
  }

  /** Forget the cached copy, for a write made around this class (a test, a restore). */
  static invalidate(): void {
    this.cached = null;
  }

  private static save(next: StoredAppearance): void {
    const value = JSON.stringify(next);
    db.insert(appSettings).values({ key: KEY, value }).onConflictDoUpdate({ target: appSettings.key, set: { value } }).run();
    this.cached = null;
  }

  /** A version greater than any before it, even across a clock that stepped back. */
  private static nextVersion(current: StoredAppearance): number {
    return Math.max(current.version + 1, Date.now());
  }

  /**
   * Set the look: the page switches, the veil, the panels' opacity and blur. Every value must
   * already have passed {@link isVeil}, {@link isPanelOpacity} and {@link isAppearancePages}.
   */
  static setLook(look: Pick<StoredAppearance, "pages" | "veil" | "panelOpacity" | "panelBlur">): Promise<StoredAppearance> {
    return lock.run(KEY, async () => {
      const current = this.get();
      this.save({ ...current, ...look, pages: { ...look.pages }, version: this.nextVersion(current) });
      return this.get();
    });
  }

  /**
   * Store a picture already accepted by {@link checkWallpaper}. The file is written, atomically,
   * before the record points at it: until then the old one is served whole.
   */
  static setWallpaper(bytes: Uint8Array): Promise<StoredAppearance> {
    return lock.run(KEY, async () => {
      await writePrivateFile(appearanceDir(), "wallpaper", bytes);
      const current = this.get();
      const version = this.nextVersion(current);
      this.save({ ...current, wallpaper: true, version, pictureVersion: version });
      return this.get();
    });
  }

  /** Remove the picture: the record stops advertising it first, then the file goes. */
  static removeWallpaper(): Promise<StoredAppearance> {
    return lock.run(KEY, async () => {
      const current = this.get();
      this.save({ ...current, wallpaper: false, version: this.nextVersion(current) });
      await rm(wallpaperPath(), { force: true });
      return this.get();
    });
  }

  /**
   * What a signed-in browser may see. The picture is advertised only while its file exists: a
   * restored backup carries the record but not the file, and must not point the page at a 404.
   */
  static async view(a: StoredAppearance = this.get()): Promise<AppearanceView> {
    const hasPicture = a.wallpaper && await Bun.file(wallpaperPath()).exists();
    return {
      wallpaperUrl: hasPicture ? wallpaperUrl(a.pictureVersion) : null,
      pages: { ...a.pages },
      veil: a.veil,
      panelOpacity: a.panelOpacity,
      panelBlur: a.panelBlur,
      version: a.version,
    };
  }
}
