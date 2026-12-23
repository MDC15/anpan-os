import { test, expect, describe, beforeAll, afterAll, afterEach } from "bun:test";
import { eq } from "drizzle-orm";
import { readdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { createApp } from "../src/app";
import { db } from "../src/db/index";
import { apiKeys, appSettings, users } from "../src/db/schema";
import { UserStore } from "../src/stores/user-store";
import { Appearance, checkWallpaper, defaultAppearance, parseAppearance, wallpaperPath } from "../src/lib/appearance";
import { API_KEY_SCOPES, keyMayAccess } from "../src/lib/api-key-scope";
import { toolsFor } from "../src/lib/mcp-tools";
import { WALLPAPER_MAX_BYTES } from "../src/constants/appearance";
import { TEST_JWT, extractCookie, loginAs } from "./helpers";

/**
 * The signed-in app's wallpaper: the read that only a browser session may make, the admin
 * routes that change it (a session too, never an API key), and the file behind it. The picture
 * goes under RUNTIME_CONFIG_DIR, which tests/preload.ts points at a throwaway folder.
 */

const app = createApp(TEST_JWT);
const request = (path: string, init: RequestInit = {}) => app.handle(new Request(`http://localhost${path}`, init));

const PNG  = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 26, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38]);
const GIF  = new TextEncoder().encode("GIF89a\x01\x00\x01\x00");
const SVG  = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`);
const HTML = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");

/** `head` followed by zeros up to `size` bytes. */
function padded(head: Uint8Array, size: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(size);
  out.set(head);
  return out;
}

interface View {
  wallpaperUrl: string | null;
  pages: { home: boolean; files: boolean; store: boolean };
  veil: number;
  panelOpacity: number;
  panelBlur: boolean;
  version: number;
}

let cookie = "";

const admin = (path: string, init: RequestInit = {}) =>
  request(`/api/settings/appearance${path}`, { ...init, headers: { cookie, ...(init.headers ?? {}) } });

function upload(bytes: Uint8Array<ArrayBuffer>, name = "w.png", type = "image/png", headers: Record<string, string> = { cookie }) {
  const form = new FormData();
  form.append("file", new File([bytes], name, { type }));
  return request("/api/settings/appearance/wallpaper", { method: "PUT", headers, body: form });
}

const LOOK = { pages: { home: true, files: true, store: true }, veil: 45, panelOpacity: 80, panelBlur: true };
const setLook = (look: unknown, headers: Record<string, string> = { cookie }) =>
  request("/api/settings/appearance", { method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(look) });

/** What a signed-in browser reads. */
const read = async () => await (await request("/api/appearance", { headers: { cookie } })).json() as View;
const get = (path: string, headers: Record<string, string> = { cookie }) => request(path, { headers });

/** Back to a server that never saw an appearance: no picture, the defaults. */
async function reset() {
  await Appearance.removeWallpaper();
  await Appearance.setLook(LOOK);
}

beforeAll(async () => {
  cookie = await loginAs();
  await reset();
});
afterAll(async () => {
  await reset();
  await db.delete(appSettings).where(eq(appSettings.key, "appearance"));
  Appearance.invalidate();
});
afterEach(reset);

describe("the read", () => {
  test("answers a signed-in browser with the defaults: no picture, every page on", async () => {
    const res = await get("/api/appearance");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      wallpaperUrl: null, pages: { home: true, files: true, store: true }, veil: 45, panelOpacity: 80, panelBlur: true,
    });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("returns only the picture's address, the look and a version", async () => {
    expect((await upload(PNG)).status).toBe(200);
    const body = await read();
    expect(Object.keys(body).sort()).toEqual(["panelBlur", "panelOpacity", "pages", "version", "veil", "wallpaperUrl"].sort());
    expect(body.wallpaperUrl).toMatch(/^\/api\/appearance\/wallpaper\?v=\d+$/);
  });

  test("the picture is advertised only while its file exists", async () => {
    expect((await upload(PNG)).status).toBe(200);
    expect((await read()).wallpaperUrl).not.toBeNull();
    // A restored backup brings the record but not the file.
    await Bun.file(wallpaperPath()).delete();
    expect((await read()).wallpaperUrl).toBeNull();
    expect((await get("/api/appearance/wallpaper")).status).toBe(404);
  });

  test("an unknown path under it is a 404", async () => {
    expect((await get("/api/appearance/secret")).status).toBe(404);
  });
});

describe("who may read it", () => {
  test("no session: 401 for the settings and the picture, and the public branding is untouched", async () => {
    expect((await upload(PNG)).status).toBe(200);
    const url = (await read()).wallpaperUrl!;
    for (const path of ["/api/appearance", "/api/appearance/wallpaper", url]) {
      expect((await request(path)).status).toBe(401);
    }
    const branding = await request("/api/branding");
    expect(branding.status).toBe(200);
    expect(Object.keys(await branding.json() as object).sort()).toEqual(["backgroundUrl", "cardBlur", "cardOpacity", "logoUrl", "title"]);
  });

  test("a forged or expired session cookie is a 401 too", async () => {
    expect((await get("/api/appearance", { cookie: "anpan_session=not-a-token" })).status).toBe(401);
    expect((await get("/api/appearance/wallpaper", { cookie: "anpan_session=" })).status).toBe(401);
  });

  describe("an API key, of any scope", () => {
    const username = `appearance-${crypto.randomUUID().slice(0, 8)}`;
    const password = "appearance-password-1";
    let userId = 0;
    const keys = {} as Record<string, string>;

    beforeAll(async () => {
      const user = await UserStore.create(username, password);
      userId = user.id;
      const login = await request("/api/auth/login", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password }),
      });
      const userCookie = extractCookie(login).cookie;
      for (const scope of API_KEY_SCOPES) {
        const minted = await request("/api/api-keys", {
          method: "POST",
          headers: { cookie: userCookie, "content-type": "application/json" },
          body: JSON.stringify({ name: `appearance-${scope}`, scope, expiresInDays: null, password }),
        });
        // A failed mint would send "Bearer undefined", refused too: the test would pass without a real key.
        expect(minted.status).toBe(200);
        keys[scope] = ((await minted.json()) as { key: string }).key;
        expect(keys[scope]).toStartWith("anpan_");
      }
    });
    afterAll(async () => {
      await db.delete(apiKeys).where(eq(apiKeys.userId, userId));
      await db.delete(users).where(eq(users.id, userId));
    });

    test("cannot read the settings or the picture (403), alone or beside a valid session", async () => {
      expect((await upload(PNG)).status).toBe(200);
      const url = (await read()).wallpaperUrl!;
      for (const scope of API_KEY_SCOPES) {
        const auth = { authorization: `Bearer ${keys[scope]}` };
        for (const path of ["/api/appearance", "/api/appearance/wallpaper", url]) {
          expect((await get(path, auth)).status).toBe(403);
          expect((await get(path, { ...auth, cookie })).status).toBe(403);
        }
      }
    });

    test("an invalid key is a 401, and a session cannot paper over it", async () => {
      const bad = { authorization: "Bearer anpan_nope_nope" };
      expect((await get("/api/appearance", bad)).status).toBe(401);
      expect((await get("/api/appearance", { ...bad, cookie })).status).toBe(401);
    });

    test("the scope table says no key at all may reach /api/appearance", () => {
      for (const scope of API_KEY_SCOPES) {
        for (const path of ["/api/appearance", "/api/appearance/wallpaper", "/api/appearance/wallpaper?v=1"]) {
          for (const method of ["GET", "HEAD", "POST", "PUT", "DELETE"]) expect(keyMayAccess(scope, method, path)).toBe(false);
        }
      }
    });

    test("cannot change it either: every admin route refuses a key (403) and nothing changes", async () => {
      const before = await read();
      for (const scope of API_KEY_SCOPES) {
        const auth = { authorization: `Bearer ${keys[scope]}` };
        for (const headers of [auth, { ...auth, cookie }]) {
          expect((await get("/api/settings/appearance", headers)).status).toBe(403);
          expect((await setLook({ ...LOOK, veil: 0 }, headers)).status).toBe(403);
          expect((await upload(PNG, "w.png", "image/png", headers)).status).toBe(403);
          expect((await request("/api/settings/appearance/wallpaper", { method: "DELETE", headers })).status).toBe(403);
        }
      }
      expect(await read()).toEqual(before);
    });
  });
});

describe("who may change it", () => {
  test("no session: 401 on every admin route, and nothing changes", async () => {
    expect((await request("/api/settings/appearance")).status).toBe(401);
    expect((await setLook({ ...LOOK, veil: 0 }, {})).status).toBe(401);
    expect((await upload(PNG, "w.png", "image/png", {})).status).toBe(401);
    expect((await request("/api/settings/appearance/wallpaper", { method: "DELETE" })).status).toBe(401);
    expect(Appearance.get().veil).toBe(45);
    expect(await Bun.file(wallpaperPath()).exists()).toBe(false);
  });

  test("a cross-site request with a good session is refused", async () => {
    expect((await setLook({ ...LOOK, veil: 0 }, { cookie, origin: "https://evil.example" })).status).toBe(403);
    expect((await upload(PNG, "w.png", "image/png", { cookie, origin: "https://evil.example" })).status).toBe(403);
    expect(Appearance.get().veil).toBe(45);
    expect(await Bun.file(wallpaperPath()).exists()).toBe(false);
  });
});

describe("uploads", () => {
  test("PNG, JPEG and WebP are accepted by their bytes, whatever they are called", async () => {
    for (const [bytes, type] of [[PNG, "image/png"], [JPEG, "image/jpeg"], [WEBP, "image/webp"]] as const) {
      expect((await upload(padded(bytes, bytes.length), "x.png", "image/png")).status).toBe(200);
      expect((await get("/api/appearance/wallpaper")).headers.get("content-type")).toBe(type);
    }
  });

  test("SVG, HTML, GIF and text are refused, however they are labelled", async () => {
    for (const [bytes, name, type] of [
      [SVG, "a.svg", "image/svg+xml"],
      [SVG, "a.png", "image/png"],
      [HTML, "a.png", "image/png"],
      [HTML, "a.html", "text/html"],
      [GIF, "a.gif", "image/gif"],
      [new TextEncoder().encode("hello"), "a.png", "image/png"],
      [new Uint8Array(0), "a.png", "image/png"],
    ] as const) {
      const res = await upload(bytes as Uint8Array<ArrayBuffer>, name, type);
      expect([422, 400]).toContain(res.status);
    }
    expect((await read()).wallpaperUrl).toBeNull();
    expect((await get("/api/appearance/wallpaper")).status).toBe(404);
  });

  test("the refusal says what is wrong", async () => {
    const res = await upload(SVG, "a.png", "image/png");
    expect(res.status).toBe(422);
    expect((await res.json() as { error: string }).error).toBe("The file is not a PNG, JPEG or WebP image");
  });

  test("5 MB exactly is allowed and not a byte more (413)", async () => {
    expect((await upload(padded(JPEG, WALLPAPER_MAX_BYTES), "b.jpg", "image/jpeg")).status).toBe(200);
    const res = await upload(padded(PNG, WALLPAPER_MAX_BYTES + 1));
    expect(res.status).toBe(413);
    expect((await res.json() as { error: string }).error).toBe("The wallpaper is larger than 5 MB");
    // The refused file replaced nothing.
    const served = await get("/api/appearance/wallpaper");
    expect(new Uint8Array(await served.arrayBuffer()).length).toBe(WALLPAPER_MAX_BYTES);
    expect(served.headers.get("content-type")).toBe("image/jpeg");
  });

  test("checkWallpaper judges the bytes and the size", () => {
    expect(checkWallpaper(PNG)).toEqual({ ok: true, type: "image/png" });
    expect(checkWallpaper(SVG)).toMatchObject({ ok: false, refusal: { status: 422 } });
    expect(checkWallpaper(padded(PNG, WALLPAPER_MAX_BYTES + 1))).toMatchObject({ ok: false, refusal: { status: 413 } });
    expect(checkWallpaper(padded(PNG, WALLPAPER_MAX_BYTES))).toMatchObject({ ok: true });
  });

  test("the file is private, written whole, and leaves no temporary file behind", async () => {
    expect((await upload(PNG)).status).toBe(200);
    const path = wallpaperPath();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);
    expect((await readdir(dirname(path))).filter(n => n.endsWith(".tmp"))).toEqual([]);
  });

  test("a refused replacement keeps the old picture and its URL", async () => {
    expect((await upload(PNG)).status).toBe(200);
    const before = await read();
    expect((await upload(SVG)).status).toBe(422);
    expect(await read()).toEqual(before);
    expect(new Uint8Array(await (await get("/api/appearance/wallpaper")).arrayBuffer())).toEqual(PNG);
  });

  test("a replacement serves the new bytes under a new address", async () => {
    expect((await upload(PNG)).status).toBe(200);
    const first = (await read()).wallpaperUrl!;
    expect((await upload(JPEG, "w.jpg", "image/jpeg")).status).toBe(200);
    const second = (await read()).wallpaperUrl!;
    expect(second).not.toBe(first);
    expect(new Uint8Array(await (await get(second)).arrayBuffer())).toEqual(JPEG);
  });

  test("saving the look does not change the picture's address, but does raise the version", async () => {
    expect((await upload(PNG)).status).toBe(200);
    const before = await read();
    expect((await setLook({ ...LOOK, veil: 20 })).status).toBe(200);
    const after = await read();
    expect(after.wallpaperUrl).toBe(before.wallpaperUrl!);
    expect(after.version).toBeGreaterThan(before.version);
  });

  test("the answer to an upload is the complete view", async () => {
    const res = await upload(PNG);
    const body = await res.json() as View;
    expect(body.wallpaperUrl).toMatch(/^\/api\/appearance\/wallpaper\?v=\d+$/);
    expect(body).toMatchObject({ pages: { home: true, files: true, store: true }, veil: 45, panelOpacity: 80, panelBlur: true });
  });
});

describe("serving the picture", () => {
  test("the sniffed type, nosniff, a lockdown CSP, and private caching for the current version", async () => {
    // Labelled PNG, really JPEG: served as what the bytes are.
    expect((await upload(JPEG, "b.png", "image/png")).status).toBe(200);
    const url = (await read()).wallpaperUrl!;
    const res = await get(url);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(res.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(res.headers.get("content-length")).toBe(String(JPEG.length));
  });

  test("a missing or out-of-date version gets the file but is never cached for good", async () => {
    expect((await upload(PNG)).status).toBe(200);
    for (const url of ["/api/appearance/wallpaper", "/api/appearance/wallpaper?v=1", "/api/appearance/wallpaper?v="]) {
      const res = await get(url);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("private, no-cache");
      expect(res.headers.get("cache-control")).not.toContain("immutable");
    }
  });

  test("404 JSON when there is none", async () => {
    const res = await get("/api/appearance/wallpaper");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "No wallpaper" });
  });

  test("a stored file that is no longer an image is not served", async () => {
    expect((await upload(PNG)).status).toBe(200);
    await Bun.write(wallpaperPath(), SVG);
    expect((await get("/api/appearance/wallpaper")).status).toBe(404);
  });
});

describe("removing", () => {
  test("deletes the file, the address and the route's answer", async () => {
    expect((await upload(PNG)).status).toBe(200);
    expect(await Bun.file(wallpaperPath()).exists()).toBe(true);
    const res = await admin("/wallpaper", { method: "DELETE" });
    expect(res.status).toBe(200);
    expect((await res.json() as View).wallpaperUrl).toBeNull();
    expect(await Bun.file(wallpaperPath()).exists()).toBe(false);
    expect((await read()).wallpaperUrl).toBeNull();
    expect((await get("/api/appearance/wallpaper")).status).toBe(404);
    // Removing what is not there is not an error.
    expect((await admin("/wallpaper", { method: "DELETE" })).status).toBe(200);
  });

  test("keeps the look the admin chose", async () => {
    expect((await setLook({ pages: { home: false, files: true, store: false }, veil: 10, panelOpacity: 55, panelBlur: false })).status).toBe(200);
    expect((await upload(PNG)).status).toBe(200);
    await admin("/wallpaper", { method: "DELETE" });
    expect(await read()).toMatchObject({ pages: { home: false, files: true, store: false }, veil: 10, panelOpacity: 55, panelBlur: false });
  });
});

describe("the look", () => {
  test("is saved whole and read back, to the admin and to every signed-in browser", async () => {
    const look = { pages: { home: true, files: false, store: true }, veil: 80, panelOpacity: 0, panelBlur: false };
    const res = await setLook(look);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject(look);
    expect(await read()).toMatchObject(look);
    expect(await (await admin("")).json()).toMatchObject(look);
  });

  test("the limits are allowed: veil 0 and 80, opacity 0 and 100", async () => {
    for (const [veil, panelOpacity] of [[0, 100], [80, 0]] as const) {
      expect((await setLook({ ...LOOK, veil, panelOpacity })).status).toBe(200);
    }
  });

  test("only whole percentages in range are taken, and a refusal changes nothing", async () => {
    const before = await read();
    for (const bad of [{ veil: 81 }, { veil: -1 }, { veil: 45.5 }, { panelOpacity: 101 }, { panelOpacity: -5 }, { panelOpacity: 80.5 }]) {
      const res = await setLook({ ...LOOK, ...bad });
      expect(res.status).toBe(422);
      expect(typeof (await res.json() as { error: string }).error).toBe("string");
    }
    expect(await read()).toEqual(before);
  });

  test("a body that is not complete or not the right shape is refused", async () => {
    for (const bad of [
      {}, { ...LOOK, pages: undefined }, { ...LOOK, pages: { home: true } }, { ...LOOK, pages: { home: 1, files: true, store: true } },
      { ...LOOK, veil: "45" }, { ...LOOK, panelBlur: "yes" }, { ...LOOK, panelBlur: undefined },
    ]) {
      expect((await setLook(bad)).status).toBe(422);
    }
    expect(Appearance.get().veil).toBe(45);
  });

  test("the version rises with every change, so a page can tell an older answer from a newer one", async () => {
    const seen = [(await read()).version];
    await setLook({ ...LOOK, veil: 10 }); seen.push((await read()).version);
    await upload(PNG); seen.push((await read()).version);
    await setLook({ ...LOOK, veil: 20 }); seen.push((await read()).version);
    await admin("/wallpaper", { method: "DELETE" }); seen.push((await read()).version);
    for (let i = 1; i < seen.length; i++) expect(seen[i]!).toBeGreaterThan(seen[i - 1]!);
  });
});

describe("the stored record", () => {
  test("a damaged value is the defaults, field by field", () => {
    const quiet = console.warn;
    console.warn = () => {};
    try {
      expect(parseAppearance("not json")).toEqual(defaultAppearance());
    } finally { console.warn = quiet; }
    expect(parseAppearance(null)).toEqual(defaultAppearance());
    expect(parseAppearance("[1]")).toEqual(defaultAppearance());
    expect(parseAppearance("7")).toEqual(defaultAppearance());
    expect(parseAppearance(JSON.stringify({
      wallpaper: "yes", pages: { home: false, files: "x", store: null }, veil: 99, panelOpacity: -2, panelBlur: "no", version: -3, pictureVersion: 1.5,
    }))).toEqual({ ...defaultAppearance(), pages: { home: false, files: true, store: true } });
    expect(parseAppearance(JSON.stringify({ wallpaper: true, pages: "all", veil: 10, version: 7, pictureVersion: 5 })))
      .toEqual({ ...defaultAppearance(), wallpaper: true, veil: 10, version: 7, pictureVersion: 5 });
  });

  test("a record that says there is a picture, with no file, means no wallpaper", async () => {
    expect((await upload(PNG)).status).toBe(200);
    await Bun.file(wallpaperPath()).delete();
    expect(Appearance.get().wallpaper).toBe(true);
    expect((await read()).wallpaperUrl).toBeNull();
  });

  test("view describes the record it is given, even if the saved one has moved on", async () => {
    await setLook({ ...LOOK, veil: 10 });
    const snapshot = Appearance.get();
    await setLook({ ...LOOK, veil: 70 });
    expect((await Appearance.view(snapshot)).veil).toBe(10);
    expect(Appearance.get().veil).toBe(70);
  });
});

describe("what agents and the API document are told", () => {
  test("the MCP tools have nothing to do with the appearance", () => {
    for (const scope of API_KEY_SCOPES) {
      expect(toolsFor(scope).filter(name => /appearance|wallpaper|background|veil/i.test(name))).toEqual([]);
    }
  });

  test("the OpenAPI document leaves the wallpaper routes out", async () => {
    const res = await request("/api/openapi.json", { headers: { cookie } });
    expect(res.status).toBe(200);
    const spec = await res.json() as { paths: Record<string, unknown> };
    expect(Object.keys(spec.paths).filter(path => /appearance/.test(path))).toEqual([]);
  });
});
