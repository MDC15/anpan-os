import { hostname as osHostname } from "node:os";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { db } from "../db/index";
import { appSettings } from "../db/schema";
import { envConfig } from "../env-config";
import {
  BRANDING_IMAGE_MAX_BYTES, BRANDING_TITLE_MAX, DEFAULT_BRANDING_TITLE, type BrandingImageKind, CARD_OPACITY_DEFAULT, isCardOpacity,
} from "../constants/branding";
import { sniffAvatarType, writePrivateFile } from "./avatar";
import type { AvatarType } from "./avatar";
import { KeyedLock } from "./keyed-lock";

/**
 * How the screens shown before sign-in look: a title, a logo and a background image.
 *
 * Everything here is PUBLIC by design: the sign-in page cannot know who is asking. So nothing
 * is ever derived from the machine (its name least of all: the page can be reached from the
 * internet through a tunnel), and only what an admin typed or uploaded is ever served.
 *
 * The record is one JSON value in app_settings, read once and cached until the next save, as
 * auth settings are. The image bytes live under RUNTIME_CONFIG_DIR/branding, one file per kind
 * under a fixed name, so no user-supplied name ever reaches a path.
 */

/** Image types a logo or background may be: the same three as avatars, and never SVG. */
export type BrandingImageType = AvatarType;

export interface StoredBranding {
  /** What the admin typed, trimmed; "" while the default applies. */
  title: string;
  /**
   * Whether each image is stored. The type is not kept: it is sniffed from the file each
   * time it is served, so it can never disagree with the bytes.
   */
  logo: boolean;
  background: boolean;
  /** Changes on every change, so an image URL carrying it can be cached for good. */
  version: number;
  /** The sign-in card's opacity over a background picture, in percent (see CARD_OPACITY_*). */
  cardOpacity: number;
  /** Whether the picture behind a see-through card is blurred. Off: the picture shows as it is. */
  cardBlur: boolean;
}

/** What the sign-in page may learn: nothing but these fields. */
export interface PublicBranding {
  title: string;
  logoUrl: string | null;
  backgroundUrl: string | null;
  cardOpacity: number;
  cardBlur: boolean;
}

const KEY = "branding";

/** A fresh copy of the defaults: no title, no images. */
export function defaultBranding(): StoredBranding {
  return { title: "", logo: false, background: false, version: 0, cardOpacity: CARD_OPACITY_DEFAULT, cardBlur: false };
}

/**
 * The stored value read field by field; anything missing or of the wrong type is its default.
 * A value that does not parse is the defaults, with a warning: the sign-in page must still work
 * when the row is damaged.
 */
export function parseBranding(raw: string | null): StoredBranding {
  const branding = defaultBranding();
  if (raw === null) return branding;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch {
    console.warn("[branding] the saved login-screen settings are not valid JSON; using the defaults");
    return branding;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return branding;
  const record = parsed as Record<string, unknown>;
  const title = typeof record.title === "string" ? checkTitle(record.title) : null;
  branding.title = title?.ok ? title.title : "";
  branding.logo = record.logo === true;
  branding.background = record.background === true;
  branding.version = typeof record.version === "number" && Number.isSafeInteger(record.version) && record.version > 0
    ? record.version : 0;
  branding.cardOpacity = isCardOpacity(record.cardOpacity) ? record.cardOpacity : CARD_OPACITY_DEFAULT;
  branding.cardBlur = record.cardBlur === true;
  return branding;
}

/** Control, line and paragraph separators: nothing a heading may carry. */
const FORBIDDEN_IN_TITLE = /[\p{Cc}\p{Zl}\p{Zp}]/u;

/**
 * A title as it would be stored: trimmed, at most {@link BRANDING_TITLE_MAX} characters, no
 * control characters. Blank is valid and means "the default".
 */
export function checkTitle(raw: string): { ok: true; title: string } | { ok: false; error: string } {
  const title = raw.trim();
  if (FORBIDDEN_IN_TITLE.test(title)) return { ok: false, error: "The title cannot contain control characters or line breaks" };
  if ([...title].length > BRANDING_TITLE_MAX) {
    return { ok: false, error: `The title is longer than ${BRANDING_TITLE_MAX} characters` };
  }
  return { ok: true, title };
}

/**
 * A machine's name as a title suggestion: the host name without a trailing ".local" (what
 * macOS and Avahi append), cut to the title limit. Offered to the admin, never applied.
 */
export function machineNameOf(hostname: string): string {
  const name = hostname.trim().replace(/\.local$/i, "").replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, "").trim();
  return [...name].slice(0, BRANDING_TITLE_MAX).join("");
}

/** Where the image files are kept. Read on each call so tests can point RUNTIME_CONFIG_DIR elsewhere. */
function brandingDir(): string {
  return join(envConfig.RUNTIME_CONFIG_DIR, "branding");
}

/** The file holding the logo or background. */
export function brandingImagePath(kind: BrandingImageKind): string {
  return join(brandingDir(), kind);
}

/** The URL an image is shown by, versioned so a change is a new address. */
export function brandingImageUrl(kind: BrandingImageKind, version: number): string {
  return `/api/branding/${kind}?v=${version}`;
}

/** A refused upload: the HTTP status and message to answer with. */
export interface ImageRefusal { status: 413 | 422; error: string }

/** What each kind is called in messages. */
const KIND_NAME: Record<BrandingImageKind, string> = { logo: "logo", background: "background image" };

/**
 * Whether `bytes` may be stored as an image of at most `maxBytes`: a PNG, JPEG or WebP by its
 * own bytes (the client's file name and declared type are whatever it chose to send), within
 * the size limit. `noun` names the image in the message ("logo"). Shared with the app's
 * wallpaper (lib/appearance), which has the same rules and its own limit.
 */
export function checkImageBytes(bytes: Uint8Array, maxBytes: number, noun: string): { ok: true; type: BrandingImageType } | { ok: false; refusal: ImageRefusal } {
  if (bytes.byteLength > maxBytes) {
    return { ok: false, refusal: { status: 413, error: `The ${noun} is larger than ${maxBytes / (1024 * 1024)} MB` } };
  }
  const type = sniffAvatarType(bytes);
  if (!type) return { ok: false, refusal: { status: 422, error: "The file is not a PNG, JPEG or WebP image" } };
  return { ok: true, type };
}

/** Whether `bytes` may be stored as the login screen's `kind`; see {@link checkImageBytes}. */
export function checkImage(kind: BrandingImageKind, bytes: Uint8Array): { ok: true; type: BrandingImageType } | { ok: false; refusal: ImageRefusal } {
  return checkImageBytes(bytes, BRANDING_IMAGE_MAX_BYTES[kind], KIND_NAME[kind]);
}

/** Changes to the record and its files happen one at a time, so the two never disagree. */
const lock = new KeyedLock();

/**
 * The saved branding, cached, and the operations that change it. Static, like the other
 * stores: there is one set per server.
 */
export class Branding {
  private static cached: StoredBranding | null = null;

  /** The saved branding (defaults when none was ever saved). Callers must not mutate it. */
  static get(): StoredBranding {
    if (!this.cached) {
      const row = db.select().from(appSettings).where(eq(appSettings.key, KEY)).get();
      this.cached = parseBranding(row?.value ?? null);
    }
    return this.cached;
  }

  /** Forget the cached copy, for a write made around this class (a test, a restore). */
  static invalidate(): void {
    this.cached = null;
  }

  private static save(next: StoredBranding): void {
    const value = JSON.stringify(next);
    db.insert(appSettings).values({ key: KEY, value }).onConflictDoUpdate({ target: appSettings.key, set: { value } }).run();
    this.cached = null;
  }

  /** A version greater than any before it, even across a clock that stepped back. */
  private static nextVersion(current: StoredBranding): number {
    return Math.max(current.version + 1, Date.now());
  }

  /** Set the title (blank returns to the default). `title` must already pass {@link checkTitle}. */
  static setTitle(title: string): Promise<StoredBranding> {
    return lock.run(KEY, async () => {
      const current = this.get();
      this.save({ ...current, title, version: this.nextVersion(current) });
      return this.get();
    });
  }

  /** Set the sign-in card's look: its opacity (which must already pass isCardOpacity) and blur. */
  static setCard(percent: number, blur: boolean): Promise<StoredBranding> {
    return lock.run(KEY, async () => {
      const current = this.get();
      this.save({ ...current, cardOpacity: percent, cardBlur: blur, version: this.nextVersion(current) });
      return this.get();
    });
  }

  /**
   * Store an image already accepted by {@link checkImage}. The file is written, atomically,
   * before the record points at it: until then the old one is served whole.
   */
  static setImage(kind: BrandingImageKind, bytes: Uint8Array): Promise<StoredBranding> {
    return lock.run(KEY, async () => {
      await writePrivateFile(brandingDir(), kind, bytes);
      const current = this.get();
      this.save({ ...current, [kind]: true, version: this.nextVersion(current) });
      return this.get();
    });
  }

  /** Remove an image: the record stops advertising it first, then the file goes. */
  static removeImage(kind: BrandingImageKind): Promise<StoredBranding> {
    return lock.run(KEY, async () => {
      const current = this.get();
      this.save({ ...current, [kind]: false, version: this.nextVersion(current) });
      await rm(brandingImagePath(kind), { force: true });
      return this.get();
    });
  }

  /**
   * What the public may see. An image is advertised only while its file exists: a restored
   * backup carries the record but not the files, and must not point the page at a 404.
   */
  static async publicView(b: StoredBranding = this.get()): Promise<PublicBranding> {
    const [hasLogo, hasBackground] = await Promise.all([
      b.logo && Bun.file(brandingImagePath("logo")).exists(),
      b.background && Bun.file(brandingImagePath("background")).exists(),
    ]);
    return {
      title: b.title || DEFAULT_BRANDING_TITLE,
      logoUrl: hasLogo ? brandingImageUrl("logo", b.version) : null,
      backgroundUrl: hasBackground ? brandingImageUrl("background", b.version) : null,
      cardOpacity: b.cardOpacity,
      cardBlur: b.cardBlur,
    };
  }

  /** This machine's name as a title suggestion; see {@link machineNameOf}. */
  static machineName(): string {
    return machineNameOf(osHostname());
  }
}
