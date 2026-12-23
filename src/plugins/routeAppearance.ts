import { Elysia, t, status } from "elysia";
import { authGuard } from "./authGuard";
import { readOriginGuard } from "./originGuard";
import { Appearance, wallpaperPath } from "../lib/appearance";
import { sniffAvatarType } from "../lib/avatar";

/**
 * The signed-in app's wallpaper and how it is laid over the pages: readable by a verified
 * browser session ONLY, and by nothing else.
 *
 * Unlike the login screen's branding (plugins/routeBranding, public because the sign-in page
 * has no session yet), this is the personal look of the app behind the password. The route
 * checks the session through authGuard, and an API key is refused whatever its scope: the
 * prefix is a "never" line in lib/api-key-scope, and the handlers refuse a key themselves as
 * well, so loosening the table alone would not open it. The admin routes that change it are
 * under /api/settings/appearance, with the other server settings.
 *
 * Another site's page cannot embed it either: a read stating `Sec-Fetch-Site: cross-site` is
 * refused (403) before the session is looked at, whatever cookie it carries.
 *
 * Caching: the picture is `private, no-cache` with an ETag naming its version, never kept
 * fresh without asking. A browser that signed out still holds the bytes in its cache, but
 * every use of them is a question to this route, which answers 401 without a session and 304
 * only to a verified one: a signed-out browser cannot show the picture from cache. The
 * `?v=` in the address only gives each picture its own cache entry; the file answered is
 * always the one of the saved record's version, so no address ever names two pictures.
 *
 * Routes — under /api/appearance, GET only:
 *   GET /           → { wallpaperUrl, pages, veil, panelOpacity, panelBlur, version }
 *   GET /wallpaper  → the picture
 */
const versionQuery = t.Object({ v: t.Optional(t.String({ maxLength: 32 })) });

/** The ETag of the picture of `version`. */
function wallpaperEtag(version: number): string {
  return `"wallpaper-${version}"`;
}

/**
 * Whether an If-None-Match header names `etag`: weak or strong, alone or in a list. `*` means
 * "any" only when it is the whole header; inside a quoted entity-tag it is just a character,
 * and a comma inside one does not split it.
 */
function matches(header: string | null, etag: string): boolean {
  if (header === null) return false;
  if (header.trim() === "*") return true;
  const tags = header.match(/(?:W\/)?"[^"]*"/g) ?? [];
  return tags.some(tag => tag.replace(/^W\//, "") === etag);
}

export function appearancePlugin(jwtSecret: string) {
  return new Elysia({ prefix: "/api/appearance" })
    .use(readOriginGuard())
    .use(authGuard(jwtSecret))
    // A key is refused here as well as in the policy table: the picture is for the person at
    // the browser, and a future edit of the table must not be the only thing keeping it so.
    .onBeforeHandle(({ apiKey }) => {
      if (apiKey) return status(403, { error: "API keys cannot read the app's appearance" });
    })
    .get("/", async ({ set }) => {
      // Never cached: a change must show on the next visit.
      set.headers["cache-control"] = "no-store";
      return await Appearance.view();
    })
    .get("/wallpaper", async ({ request, set }) => {
      const stored = Appearance.get();
      const notFound = () => {
        set.status = 404;
        return { error: "No wallpaper" };
      };
      if (!stored.wallpaper) return notFound();
      // The file of the saved record's version, and no other: one that has since been replaced
      // or swept is gone, and the answer is "none", never a different picture.
      const file = Bun.file(wallpaperPath(stored.pictureVersion));
      const etag = wallpaperEtag(stored.pictureVersion);
      // The type comes from the bytes themselves, as it did when they were accepted: nothing
      // the client ever said about the file is trusted, and a file that has since become
      // something else is not served at all. Only the start is read to decide, so a
      // revalidation that ends in a 304 does not read the whole picture.
      let type: ReturnType<typeof sniffAvatarType>;
      try {
        type = sniffAvatarType(new Uint8Array(await file.slice(0, 16).arrayBuffer()));
      } catch {
        return notFound();
      }
      if (!type) return notFound();
      const headers = {
        etag,
        // Revalidated on every use, so the session is checked every time (see above); `private`
        // keeps shared caches out, `Vary: Cookie` keeps one visitor's answer from another's.
        "cache-control": "private, no-cache",
        vary: "Cookie",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'",
      };
      // Reached only with a verified session (authGuard), so a 304 reveals nothing to anyone else.
      if (matches(request.headers.get("if-none-match"), etag)) return new Response(null, { status: 304, headers });
      let bytes: Uint8Array<ArrayBuffer>;
      try {
        bytes = new Uint8Array(await file.arrayBuffer());
      } catch {
        return notFound();   // swept between the two reads
      }
      return new Response(bytes, {
        headers: { ...headers, "content-type": type, "content-length": String(bytes.byteLength) },
      });
    }, { query: versionQuery });
}
