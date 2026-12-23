import { Elysia, ElysiaCustomStatusResponse, InvalidFileType } from "elysia";
// Embedded as text, so the single-file build serves it with nothing on disk.
import anpanIconSvg from "./public/anpan-icon.svg" with { type: "text" };
import { authPlugin } from "./plugins/routeAuth";
import { passkeyPlugin } from "./plugins/routePasskey";
import { apiPlugin } from "./plugins/routeApi";
import { dockerPlugin } from "./plugins/routeDocker";
import { composePlugin } from "./plugins/routeCompose";
import { systemPlugin } from "./plugins/routeSystem";
import { filesPlugin } from "./plugins/routeFiles";
import { sambaPlugin } from "./plugins/routeSamba";
import { casaosPlugin } from "./plugins/routeCasaos";
import { portsPlugin }      from "./plugins/routePorts";
import { bookmarksPlugin }  from "./plugins/routeBookmarks";
import { musicPlugin }      from "./plugins/routeMusic";
import { appStorePlugin }   from "./plugins/routeAppStore";
import { updateCheckPlugin } from "./plugins/routeUpdateCheck";
import { jobsPlugin } from "./plugins/routeJobs";
import { backupsPlugin }    from "./plugins/routeBackups";
import { mcpPlugin }        from "./plugins/routeMcp";
import { apiKeysPlugin }    from "./plugins/routeApiKeys";
import { terminalPlugin }   from "./plugins/routeTerminal";
import { twoFactorPlugin }  from "./plugins/routeTwoFactor";
import { oidcPlugin }       from "./plugins/routeOidc";
import { serverSettingsPlugin } from "./plugins/routeServerSettings";
import { brandingPlugin }   from "./plugins/routeBranding";
import { appearancePlugin } from "./plugins/routeAppearance";
import { uploadRefusalResponse } from "./plugins/uploadGuard";
import { INSTANCE_ID }      from "./lib/instance";
import { openapiPlugin }    from "./plugins/openapi";

function errorPage(title: string, detail: string, stack?: string): Response {
  const rows = stack
    ? stack.split("\n").map(l => `<tr><td>${l.replace(/</g, "&lt;")}</td></tr>`).join("")
    : "";
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>500 – ${title.replace(/</g, "&lt;")}</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{background:#0a0a0f;color:#e5e7eb;font-family:ui-monospace,monospace;padding:2rem}
    h1{color:#f87171;font-size:1.25rem;margin-bottom:.5rem}
    p{color:#9ca3af;font-size:.85rem;margin-bottom:1.5rem}
    details{border:1px solid #374151;border-radius:.5rem;overflow:hidden}
    summary{background:#111827;padding:.75rem 1rem;cursor:pointer;font-size:.8rem;color:#6b7280}
    summary:hover{color:#d1d5db}
    table{width:100%;border-collapse:collapse}
    td{padding:.25rem 1rem;font-size:.75rem;color:#d1fae5;border-bottom:1px solid #1f2937;white-space:pre}
    tr:last-child td{border-bottom:none}
  </style>
</head>
<body>
  <h1>&#x1f4a5; ${title.replace(/</g, "&lt;")}</h1>
  <p>${detail.replace(/</g, "&lt;")}</p>
  ${rows ? `<details open><summary>Stack trace</summary><table>${rows}</table></details>` : ""}
</body>
</html>`;
  return new Response(html, { status: 500, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

/** Core API app — no frontend routes, no listen. Used by server.ts and unit tests. */
export function createApp(jwtSecret: string) {
  // The MCP tools call the API in-process through the finished app, which does not exist
  // yet while its plugins are being added; this is filled in once it does.
  let handle: (request: Request) => Promise<Response> = () => Promise.reject(new Error("app not ready"));
  const app = new Elysia()
    .onError(({ error, code, request }) => {
      // An image upload turned away before its body was read; see plugins/uploadGuard.
      const refusal = uploadRefusalResponse(code, error);
      if (refusal) return refusal;
      // A status thrown on purpose -- `throw status(403, …)`, as the cross-site guard does --
      // is an answer, not a failure. Without this it fell through to the 500 below, so a
      // refusal was reported as a server crash.
      if (error instanceof ElysiaCustomStatusResponse) {
        const body = error.response;
        return typeof body === "string"
          ? new Response(body, { status: error.code as number })
          : Response.json(body, { status: error.code as number });
      }
      // Without this an unknown route fell through to the 500 below, so a typo in a URL
      // looked like a server crash.
      if (code === "NOT_FOUND") return Response.json({ error: "Not found" }, { status: 404 });
      // A t.File({ type }) upload whose bytes are not that type -- Elysia sniffs them with
      // file-type. It carries a 422 of its own but no case above, so it surfaced as a 500.
      if (error instanceof InvalidFileType) {
        return Response.json({ error: "The file's contents are not an accepted type" }, { status: 422 });
      }
      if (code === "VALIDATION") {
        const first = [...error.all][0];
        return Response.json(
          { error: first?.message ?? error.message },
          { status: 422 },
        );
      }
      console.error(`[500] ${request.method} ${new URL(request.url).pathname}`, error);
      const isApi = new URL(request.url).pathname.startsWith("/api/");
      if (isApi) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
      }
      return errorPage(
        error instanceof Error ? error.constructor.name : "Internal Server Error",
        error instanceof Error ? error.message : String(error),
        error instanceof Error ? error.stack : undefined,
      );
    })
    .use(authPlugin(jwtSecret))
    .use(passkeyPlugin(jwtSecret))
    .use(twoFactorPlugin(jwtSecret))
    .use(oidcPlugin(jwtSecret))
    // Cookie-only too: who can sign in is not a key's to change.
    .use(serverSettingsPlugin(jwtSecret))
    // The login screen's title, logo and background, readable before anyone signs in: the one
    // public plugin that is not under /api/auth. See plugins/routeBranding.ts.
    .use(brandingPlugin)
    // The signed-in app's wallpaper: the opposite of the branding above, readable by a browser
    // session only. See plugins/routeAppearance.ts.
    .use(appearancePlugin(jwtSecret))
    .use(apiPlugin(jwtSecret))
    .use(dockerPlugin(jwtSecret))
    .use(composePlugin(jwtSecret))
    .use(systemPlugin(jwtSecret))
    .use(filesPlugin(jwtSecret))
    .use(sambaPlugin(jwtSecret))
    .use(casaosPlugin(jwtSecret))
    .use(portsPlugin(jwtSecret))
    .use(bookmarksPlugin(jwtSecret))
    .use(musicPlugin(jwtSecret))
    .use(appStorePlugin(jwtSecret))
    .use(updateCheckPlugin(jwtSecret))
    .use(jobsPlugin(jwtSecret))
    .use(backupsPlugin(jwtSecret))
    // POST /api/mcp -- tools for AI agents over the API; see plugins/routeMcp.ts.
    .use(mcpPlugin(jwtSecret, request => handle(request)))
    // Cookie-only key management -- not behind authGuard, which accepts keys.
    .use(apiKeysPlugin(jwtSecret))
    // WS /api/terminal -- cookie-only too, for the same reason.
    .use(terminalPlugin(jwtSecret))
    // GET /api/openapi.json -- the spec for API-key clients; see plugins/openapi.ts.
    .use(openapiPlugin(jwtSecret))
    // `instance` tells one server process from the next; see lib/instance.
    .get("/api/health", () => ({ status: "ok", instance: INSTANCE_ID }))
    // The logo at a fixed address, for whatever must link to it from outside the app: an
    // identity provider's client logo, a bookmark, another dashboard. The app's own pages
    // use the bundled copy, whose name changes with each build. A static Response, like
    // /api/* below, so it outranks the page's catch-all GET /*.
    .get("/anpan-icon.svg", new Response(anpanIconSvg, {
      headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" },
    }))
    // The SPA's catch-all GET /* would otherwise answer an unknown API path with the app's
    // HTML and a 200, so a client calling a removed endpoint got a page instead of an error.
    // A static Response, not a function: the SPA bundle lives in Bun.serve's native route
    // table, which is consulted before Elysia's router, so only a route registered there
    // too can outrank /*. And a plain route, not a hook — a hook would stop the bundle being
    // served natively at all.
    .get("/api/*", Response.json({ error: "Not found" }, { status: 404 }));
  handle = request => app.handle(request);
  return app;
}

export type App = ReturnType<typeof createApp>;
