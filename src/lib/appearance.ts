import { readdir, rm } from "node:fs/promises";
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
 * picture is one file under RUNTIME_CONFIG_DIR/appearance, named by the picture's version
 * (`wallpaper-<pictureVersion>`), so no user-supplied name ever reaches a path.
 *
 * The version in the name is what keeps record and bytes honest. A new picture is written
 * under its own new name, the record is committed to it, and only then is the old file
 * deleted: a failed save leaves the old picture untouched, and a reader that holds the record
 * of version N reads the file of version N or none at all, never the bytes of another. A
 * record whose file is missing (a restored backup carries the record, not the file) is simply
 * no picture, and files of any other version are ignored and swept.
 *
 * The data model stays open to a picture per page later: the switches are already keyed by
 * page, and a per-page picture would be another file name beside this one and a map next to
 * `wallpaper`.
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

/** Every name a picture file has had or can have, and the temporary files its writes leave. */
const PICTURE_FILES = /^(wallpaper(-\d+)?|\.wallpaper(-\d+)?\..+\.tmp)$/;

/** The file name of the picture of `version`. */
export function wallpaperFileName(version: number): string {
  return `wallpaper-${version}`;
}

/** The file holding the wallpaper of `version` (by default, the saved record's). */
export function wallpaperPath(version: number = Appearance.get().pictureVersion): string {
  return join(appearanceDir(), wallpaperFileName(version));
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
 * Delete the files of every picture but `keep`'s (all of them when null). A file that cannot
 * be deleted is logged and left: the record is already committed, and an unreferenced file is
 * ignored by readers, so it must not fail the change that made it stale.
 */
async function sweepPictures(keep: number | null): Promise<void> {
  const dir = appearanceDir();
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    console.warn(`[appearance] cannot list ${dir}: ${err instanceof Error ? err.message : err}`);
    return;
  }
  const kept = keep === null ? null : wallpaperFileName(keep);
  for (const name of names) {
    if (name === kept || !PICTURE_FILES.test(name)) continue;
    try {
      await rm(join(dir, name), { force: true });
    } catch (err) {
      console.warn(`[appearance] cannot delete ${name}: ${err instanceof Error ? err.message : err}`);
    }
  }
}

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
   * Store a picture already accepted by {@link checkWallpaper}. It is written, atomically,
   * under the name of the version it will have; then the record is committed to it; and only
   * then is the previous picture's file deleted. Until the commit the old record and the old
   * file are what everyone sees, whole; if the commit fails the new file is removed again.
   */
  static setWallpaper(bytes: Uint8Array): Promise<StoredAppearance> {
    return lock.run(KEY, async () => {
      const current = this.get();
      const version = this.nextVersion(current);
      await writePrivateFile(appearanceDir(), wallpaperFileName(version), bytes);
      try {
        this.save({ ...current, wallpaper: true, version, pictureVersion: version });
      } catch (err) {
        await rm(wallpaperPath(version), { force: true });
        throw err;
      }
      await sweepPictures(version);
      return this.get();
    });
  }

  /** Remove the picture: the record stops advertising it first, then the files go. */
  static removeWallpaper(): Promise<StoredAppearance> {
    return lock.run(KEY, async () => {
      const current = this.get();
      this.save({ ...current, wallpaper: false, version: this.nextVersion(current) });
      await sweepPictures(null);
      return this.get();
    });
  }

  /**
   * Delete every picture file the record does not name: what a restored backup leaves (the
   * record changed, the files did not), a failed delete after a replacement, a write cut off
   * by a crash. Run at start-up, where a restore ends; harmless at any time.
   */
  static sweep(): Promise<void> {
    return lock.run(KEY, async () => {
      const current = this.get();
      await sweepPictures(current.wallpaper ? current.pictureVersion : null);
    });
  }

  /**
   * What a signed-in browser may see. The picture is advertised only while the file of its
   * version exists: a restored backup carries the record but not the file (or the file of an
   * unrelated version), and must not point the page at a 404.
   */
  static async view(a: StoredAppearance = this.get()): Promise<AppearanceView> {
    const hasPicture = a.wallpaper && await Bun.file(wallpaperPath(a.pictureVersion)).exists();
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
