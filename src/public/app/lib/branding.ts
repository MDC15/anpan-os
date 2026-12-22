import { BRANDING_TITLE_MAX, BRANDING_URL_RE, CARD_OPACITY_DEFAULT, DEFAULT_BRANDING_TITLE, isCardOpacity } from "../../../constants/branding";

/**
 * The login screen's branding as the browser holds it: pure logic, no DOM, so tests can run it.
 *
 * What the server answers at GET /api/branding is kept in localStorage, and the page paints
 * from that copy at once (the store starts from it; index.html sets the tab title from it
 * before the first paint), then replaces it with the server's answer when that arrives. A
 * visitor therefore never sees the default title flash before the custom one.
 */

export interface Branding {
  /** Never blank: the default stands in. */
  title: string;
  /** Versioned same-origin URLs, or null for the anpan icon and the plain background. */
  logoUrl: string | null;
  backgroundUrl: string | null;
  /** The sign-in card's opacity over a background picture, in percent. */
  cardOpacity: number;
  /** Whether the picture behind a see-through card is blurred. */
  cardBlur: boolean;
}

/** localStorage key. The inline script in index.html reads it too and must agree. */
export const BRANDING_CACHE_KEY = "anpan-branding";

export const DEFAULT_BRANDING: Branding = { title: DEFAULT_BRANDING_TITLE, logoUrl: null, backgroundUrl: null, cardOpacity: CARD_OPACITY_DEFAULT, cardBlur: false };

/** The title to show: trimmed and cut to the limit, and the default when blank or not text. */
export function titleOf(title: unknown): string {
  if (typeof title !== "string") return DEFAULT_BRANDING_TITLE;
  const trimmed = [...title.trim()].slice(0, BRANDING_TITLE_MAX).join("");
  return trimmed || DEFAULT_BRANDING_TITLE;
}

/**
 * A page's tab title: the branding's title, and the page's name before it where it has one
 * ("Terminal | ser8").
 */
export function tabTitle(brandTitle: string, page?: string): string {
  return page ? `${page} | ${brandTitle}` : brandTitle;
}

/**
 * The new tab title when the branding's title changes from `previous` to `next`, given what the
 * tab shows now. Only a tab still showing the brand's own title follows it: one that a page has
 * named ("Terminal | ser8") is left to that page.
 */
export function nextTabTitle(current: string, previous: string, next: string): string {
  return asTabText(current) === asTabText(previous) ? next : current;
}

/**
 * A title as `document.title` reads it back: runs of ASCII whitespace collapsed to one space,
 * and trimmed (the HTML spec's "strip and collapse"). A stored title like "Home  Server" is
 * therefore never equal to what the tab reports, and must be compared in this form.
 */
function asTabText(title: string): string {
  return title.replace(/[\t\n\f\r ]+/g, " ").trim();
}

/**
 * Whether an answer of version `answer` may replace what a page shows at version `shown`:
 * not if a newer one was taken already (answers to requests made close together can arrive in
 * either order). The same version is taken: it is a re-read, or the same change again.
 */
export function isNotOlder(answer: number, shown: number): boolean {
  return answer >= shown;
}

/** One image URL as the server forms it for `kind`; anything else, such as a tampered cache's, is null. */
function imageUrl(value: unknown, kind: "logo" | "background"): string | null {
  if (typeof value !== "string") return null;
  const match = BRANDING_URL_RE.exec(value);
  return match?.[1] === kind ? value : null;
}

/**
 * Branding from an untrusted value (a server answer or a stored copy), or null when it is not
 * an object at all. Fields are checked one by one, so a damaged part falls back to its default
 * instead of discarding the rest; an image URL must have exactly the shape the server makes,
 * so what the page loads is never an address someone planted.
 */
export function parseBranding(value: unknown): Branding | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  return {
    title: titleOf(record.title),
    logoUrl: imageUrl(record.logoUrl, "logo"),
    backgroundUrl: imageUrl(record.backgroundUrl, "background"),
    cardOpacity: isCardOpacity(record.cardOpacity) ? record.cardOpacity : CARD_OPACITY_DEFAULT,
    cardBlur: record.cardBlur === true,
  };
}

/** What a branding cache needs of the browser's storage. */
export type BrandingStorage = Pick<Storage, "getItem" | "setItem"> | null;

/** The cached branding; anything missing, unreadable or not JSON is the default. */
export function readCachedBranding(storage: BrandingStorage): Branding {
  try {
    const raw = storage?.getItem(BRANDING_CACHE_KEY);
    return (raw ? parseBranding(JSON.parse(raw)) : null) ?? DEFAULT_BRANDING;
  } catch {
    return DEFAULT_BRANDING;
  }
}

/** Remember `branding` for the next visit. Storage that is full or blocked is not an error. */
export function writeCachedBranding(storage: BrandingStorage, branding: Branding): void {
  try {
    storage?.setItem(BRANDING_CACHE_KEY, JSON.stringify(branding));
  } catch {
    // Not remembered; the page still shows it for this visit.
  }
}

/** Two brandings that show the same thing. */
export const sameBranding = (a: Branding, b: Branding): boolean =>
  a.title === b.title && a.logoUrl === b.logoUrl && a.backgroundUrl === b.backgroundUrl && a.cardOpacity === b.cardOpacity && a.cardBlur === b.cardBlur;

/**
 * What a settings page holds but has not saved yet, for a preview. Each field left undefined
 * shows the saved value.
 */
export interface BrandingDraft {
  /** The title as typed. Blank is the default, as the real screen would show it. */
  title?: string;
  /** An image chosen but not uploaded (an object URL), shown in place of the saved one. */
  logoUrl?: string | null;
  backgroundUrl?: string | null;
  cardOpacity?: number;
  cardBlur?: boolean;
}

/**
 * The branding a preview shows: `saved`, with what `draft` changes on top. A pending image
 * replaces the saved one, and none pending (null or undefined) leaves the saved one, or none
 * when it was removed. A title is shown as the server would store it; an opacity out of range
 * is ignored, as the server would refuse it.
 */
export function previewBranding(saved: Branding, draft: BrandingDraft): Branding {
  return {
    title: draft.title === undefined ? saved.title : titleOf(draft.title),
    logoUrl: draft.logoUrl ?? saved.logoUrl,
    backgroundUrl: draft.backgroundUrl ?? saved.backgroundUrl,
    cardOpacity: isCardOpacity(draft.cardOpacity) ? draft.cardOpacity : saved.cardOpacity,
    cardBlur: draft.cardBlur ?? saved.cardBlur,
  };
}

/**
 * The size an image of `width`×`height` is drawn at so its longer side is at most `maxEdge`,
 * keeping its shape and never enlarging it. Null for a size that is not a real image's.
 */
export function fitWithin(width: number, height: number, maxEdge: number): { width: number; height: number } | null {
  if (![width, height, maxEdge].every(n => Number.isFinite(n) && n > 0)) return null;
  const longest = Math.max(width, height);
  if (longest <= maxEdge) return { width: Math.round(width), height: Math.round(height) };
  const scale = maxEdge / longest;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * Whether a picked image must be redrawn before upload: it is larger than `maxEdge` on its
 * longer side, or already bigger in bytes than `keepBelowBytes`. A small one goes up untouched,
 * so a logo's own PNG keeps exactly the pixels it was made with.
 */
export function needsRedraw(width: number, height: number, bytes: number, maxEdge: number, keepBelowBytes: number): boolean {
  return Math.max(width, height) > maxEdge || bytes > keepBelowBytes;
}
