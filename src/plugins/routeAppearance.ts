import { Elysia, t, status } from "elysia";
import { authGuard } from "./authGuard";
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
 * Routes — under /api/appearance, GET only:
 *   GET /           → { wallpaperUrl, pages, veil, panelOpacity, panelBlur, version }
 *   GET /wallpaper  → the picture
 */
const versionQuery = t.Object({ v: t.Optional(t.String({ maxLength: 32 })) });

export function appearancePlugin(jwtSecret: string) {
  return new Elysia({ prefix: "/api/appearance" })
    .use(authGuard(jwtSecret))
    // A key is refused here as well as in the policy table: the picture is for the person at
    // the browser, and a future edit of the table must not be the only thing keeping it so.
    .onBeforeHandle(({ apiKey }) => {
      if (apiKey) return status(403, { error: "API keys cannot read the app's appearance" });
    })
    .get("/", async ({ set }) => {
      // Never cached: a change must show on the next visit, and the picture's URL carries the
      // long cache.
      set.headers["cache-control"] = "no-store";
      return await Appearance.view();
    })
    .get("/wallpaper", async ({ query, set }) => {
      const stored = Appearance.get();
      const file = Bun.file(wallpaperPath());
      if (!stored.wallpaper || !(await file.exists())) {
        set.status = 404;
        return { error: "No wallpaper" };
      }
      // The type comes from the bytes themselves, as it did when they were accepted: nothing
      // the client ever said about the file is trusted, and a file that has since become
      // something else is not served at all.
      const bytes = new Uint8Array(await file.arrayBuffer());
      const type = sniffAvatarType(bytes);
      if (!type) {
        set.status = 404;
        return { error: "No wallpaper" };
      }
      // Kept for good only under the URL that names the picture's current version: a new
      // picture is a new URL. Anything else gets the current file but must not be kept, or
      // an out-of-date copy could outlive the change. `private`: it sits behind a sign-in.
      const current = query.v === String(stored.pictureVersion);
      return new Response(bytes, {
        headers: {
          "content-type": type,
          "content-length": String(bytes.byteLength),
          "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'none'",
          "cache-control": current ? "private, max-age=31536000, immutable" : "private, no-cache",
        },
      });
    }, { query: versionQuery });
}
