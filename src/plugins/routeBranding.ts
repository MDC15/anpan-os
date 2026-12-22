import { Elysia, t } from "elysia";
import type { BrandingImageKind } from "../constants/branding";
import { Branding, brandingImagePath } from "../lib/branding";
import { sniffAvatarType } from "../lib/avatar";

/**
 * The login screen's branding, readable WITHOUT signing in: the sign-in page needs it before
 * there is a session.
 *
 * Public on purpose, and only these routes. Whether a route needs a session is decided by
 * whether its plugin uses authGuard (or checks the session itself), so these are public by
 * not doing either; the admin routes that change branding are under /api/settings/branding,
 * with the other server settings. What is served is only what an admin typed or uploaded:
 * never the machine's name, never anything about the server.
 *
 * Routes — under /api/branding, GET only:
 *   GET /            → { title, logoUrl, backgroundUrl, cardOpacity, cardBlur }, the URLs versioned (?v=)
 *   GET /logo        → the logo image
 *   GET /background  → the background image
 */
/** The stored image of `kind` as a response, or a 404 JSON answer when there is none. */
async function serveImage(kind: BrandingImageKind, version: string | undefined, set: { status?: number | string }): Promise<Response | { error: string }> {
  const file = Bun.file(brandingImagePath(kind));
  const stored = Branding.get();
  if (!stored[kind] || !(await file.exists())) {
    set.status = 404;
    return { error: "No image" };
  }
  // The type comes from the bytes themselves, as it did when they were accepted: nothing the
  // client ever said about the file is trusted, and a file that has since become something
  // else is not served at all.
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = sniffAvatarType(bytes);
  if (!type) {
    set.status = 404;
    return { error: "No image" };
  }
  // The URL carries the version, so one that is current can be kept for good: a new image
  // is a new URL. Anything else (no version, an old one) gets the current file, but must not
  // be kept, or an out-of-date copy could outlive the change.
  const current = version === String(stored.version);
  return new Response(bytes, {
    headers: {
      "content-type": type,
      "content-length": String(bytes.byteLength),
      // nosniff stops a browser second-guessing the type, and the CSP keeps the bytes inert
      // even if one were opened as a document.
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'",
      "cache-control": current ? "public, max-age=31536000, immutable" : "no-cache",
    },
  });
}

const versionQuery = t.Object({ v: t.Optional(t.String({ maxLength: 32 })) });

export const brandingPlugin = new Elysia({ prefix: "/api/branding" })
  .get("/", async ({ set }) => {
    // Never cached: a change must show on the next visit, and the image URLs it names are
    // what carry the long cache.
    set.headers["cache-control"] = "no-store";
    return await Branding.publicView();
  })
  .get("/logo", ({ query, set }) => serveImage("logo", query.v, set), { query: versionQuery })
  .get("/background", ({ query, set }) => serveImage("background", query.v, set), { query: versionQuery });
