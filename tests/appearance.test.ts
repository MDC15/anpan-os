import { test, expect, describe, beforeAll, afterAll, afterEach, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { readFileSync, readdirSync } from "node:fs";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createApp } from "../src/app";
import { db } from "../src/db/index";
import { apiKeys, appSettings, users } from "../src/db/schema";
import { UserStore } from "../src/stores/user-store";
import { Appearance, checkWallpaper, defaultAppearance, parseAppearance, wallpaperFileName, wallpaperPath } from "../src/lib/appearance";
import { API_KEY_SCOPES, keyMayAccess } from "../src/lib/api-key-scope";
import { toolsFor } from "../src/lib/mcp-tools";
import { WALLPAPER_MAX_BYTES } from "../src/constants/appearance";
import { BRANDING_IMAGE_MAX_BYTES } from "../src/constants/branding";
import { MULTIPART_OVERHEAD } from "../src/plugins/uploadGuard";
import { TEST_JWT, extractCookie, formInit, loginAs } from "./helpers";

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

async function upload(bytes: Uint8Array<ArrayBuffer>, name = "w.png", type = "image/png", headers: Record<string, string> = { cookie }) {
  const form = new FormData();
  form.append("file", new File([bytes], name, { type }));
  return request("/api/settings/appearance/wallpaper", { method: "PUT", ...await formInit(form, headers) });
}

const LOOK = { pages: { home: true, files: true, store: true }, veil: 45, panelOpacity: 80, panelBlur: true };
const setLook = (look: unknown, headers: Record<string, string> = { cookie }) =>
  request("/api/settings/appearance", { method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(look) });

/** What a signed-in browser reads. */
const read = async () => await (await request("/api/appearance", { headers: { cookie } })).json() as View;
const get = (path: string, headers: Record<string, string> = { cookie }) => request(path, { headers });

/** Write a fixture file, making its folder first: a clean checkout has no appearance folder until an upload makes one. */
async function plant(path: string, bytes: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
}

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

/** The routes that take one image, with the limit and the name each refusal uses. */
const UPLOAD_ROUTES = [
  { path: "/api/settings/branding/logo", max: BRANDING_IMAGE_MAX_BYTES.logo, noun: "logo" },
  { path: "/api/settings/branding/background", max: BRANDING_IMAGE_MAX_BYTES.background, noun: "background image" },
  { path: "/api/settings/appearance/wallpaper", max: WALLPAPER_MAX_BYTES, noun: "wallpaper" },
] as const;

/** A PUT whose body is a stream of `chunks` chunks that counts how many times it was pulled. */
function streamedPut(path: string, headers: Record<string, string>, chunks = 4) {
  const read = { pulls: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      read.pulls++;
      if (read.pulls > chunks) controller.close();
      else controller.enqueue(new Uint8Array(1024));
    },
  }, { highWaterMark: 0 });   // pulled only when somebody reads it
  const response = request(path, { method: "PUT", headers, body, duplex: "half" } as RequestInit);
  return { response, read };
}

const FORM_TYPE = "multipart/form-data; boundary=anpan";

describe("an upload is judged by its headers, before its body is read", () => {
  describe.each(UPLOAD_ROUTES)("$path", ({ path, max, noun }) => {
    const limit = max + MULTIPART_OVERHEAD;

    test("a Content-Length above the limit is a 413 and the body is never read, with a session", async () => {
      const { response, read } = streamedPut(path, { cookie, "content-type": FORM_TYPE, "content-length": String(limit + 1) });
      const res = await response;
      expect(res.status).toBe(413);
      expect((await res.json() as { error: string }).error).toBe(`The ${noun} is larger than ${max / (1024 * 1024)} MB`);
      expect(read.pulls).toBe(0);
    });

    test("without a session it is a 401, however large, and the body is never read", async () => {
      const sent: Record<string, string>[] = [
        { "content-type": FORM_TYPE, "content-length": String(limit + 1) },
        { cookie: "anpan_session=not-a-token", "content-type": FORM_TYPE, "content-length": "5000000000" },
      ];
      for (const headers of sent) {
        const { response, read } = streamedPut(path, headers);
        expect((await response).status).toBe(401);
        expect(read.pulls).toBe(0);
      }
    });

    test("an API key and a cross-site page are refused (403) before the body is read, too", async () => {
      const refused: Record<string, string>[] = [{ authorization: "Bearer anpan_whatever" }, { origin: "https://evil.example" }];
      for (const extra of refused) {
        const { response, read } = streamedPut(path, { cookie, ...extra, "content-type": FORM_TYPE, "content-length": String(limit + 1) });
        expect((await response).status).toBe(403);
        expect(read.pulls).toBe(0);
      }
    });

    test("a body that does not state its size is a 411: chunked, or no Content-Length, and it is never read", async () => {
      const unsized: Record<string, string>[] = [{ "transfer-encoding": "chunked" }, {}, { "transfer-encoding": "chunked", "content-length": "10" }];
      for (const extra of unsized) {
        const { response, read } = streamedPut(path, { cookie, "content-type": FORM_TYPE, ...extra });
        const res = await response;
        expect(res.status).toBe(411);
        expect((await res.json() as { error: string }).error).toContain("Content-Length");
        expect(read.pulls).toBe(0);
      }
    });

    test("a Content-Length that is not a number is a 400", async () => {
      for (const length of ["abc", "-5", "1e9", "", "12 34"]) {
        const { response, read } = streamedPut(path, { cookie, "content-type": FORM_TYPE, "content-length": length });
        expect((await response).status).toBe(400);
        expect(read.pulls).toBe(0);
      }
    });

    test("the multipart overhead is allowed: a Content-Length at the limit goes on to be read, one byte more does not", async () => {
      const at = streamedPut(path, { cookie, "content-type": FORM_TYPE, "content-length": String(limit) });
      // Past the guard, the body (a few KB of zeros, not multipart) is read and found malformed: anything but 411/413.
      expect([411, 413]).not.toContain((await at.response).status);
      expect(at.read.pulls).toBeGreaterThan(0);
      const over = streamedPut(path, { cookie, "content-type": FORM_TYPE, "content-length": String(limit + 1) });
      expect((await over.response).status).toBe(413);
    });
  });

  test("nothing was stored by any refused upload", async () => {
    expect(readdirSync(dirname(wallpaperPath())).filter(n => n.startsWith("wallpaper")).length).toBe(0);
    expect((await read()).wallpaperUrl).toBeNull();
  });
});

describe("on a real listener", () => {
  const server = createApp(TEST_JWT).listen({ port: 0, hostname: "127.0.0.1" });
  const port = server.server?.port ?? 0;
  if (port === 0) throw new Error("the test listener did not start");
  afterAll(async () => { await server.stop(true); });

  /** What the server first says to `head`, sent as the whole request and with no body after it. */
  async function firstWords(head: string, then = ""): Promise<string> {
    let received = "";
    const done = Promise.withResolvers<string>();
    const timer = setTimeout(() => done.resolve(`TIMEOUT after: ${received}`), 3000);
    const socket = await Bun.connect({
      hostname: "127.0.0.1", port,
      socket: {
        data(_socket, data) { received += new TextDecoder().decode(data); if (received.includes("\r\n")) done.resolve(received); },
        close() { done.resolve(received); },
        error(_socket, error) { done.reject(error); },
      },
    });
    socket.write(head + then);
    const words = await done.promise;
    clearTimeout(timer);
    socket.end();
    return words;
  }

  const head = (extra: string[]) => [
    "PUT /api/settings/appearance/wallpaper HTTP/1.1", "Host: 127.0.0.1", `Cookie: ${cookie}`, `Content-Type: ${FORM_TYPE}`, ...extra, "", "",
  ].join("\r\n");

  test("a body announced as 100 MB is refused (413) on its headers alone: the server does not wait for it", async () => {
    expect(await firstWords(head(["Content-Length: 104857600"]))).toStartWith("HTTP/1.1 413");
  });

  test("so is one announced by a visitor with no session (401)", async () => {
    const anonymous = head(["Content-Length: 104857600"]).replace(`Cookie: ${cookie}\r\n`, "");
    expect(await firstWords(anonymous)).toStartWith("HTTP/1.1 401");
  });

  test("a chunked body is refused (411) as soon as its first chunk arrives, without waiting for the rest", async () => {
    expect(await firstWords(head(["Transfer-Encoding: chunked"]), "5\r\nhello\r\n")).toStartWith("HTTP/1.1 411");
  });

  test("a real client's streamed upload is chunked, so it is refused; its form upload carries a length and works", async () => {
    const url = `http://127.0.0.1:${port}/api/settings/appearance/wallpaper`;
    const chunked = await fetch(url, {
      method: "PUT", headers: { cookie, "content-type": FORM_TYPE },
      body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(100)); c.close(); } }), duplex: "half",
    } as RequestInit);
    expect(chunked.status).toBe(411);

    const form = new FormData();
    form.append("file", new File([PNG], "w.png", { type: "image/png" }));
    const ok = await fetch(url, { method: "PUT", headers: { cookie }, body: form });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as View).wallpaperUrl).toMatch(/^\/api\/appearance\/wallpaper\?v=\d+$/);
  });
});

/** The names of the picture files (and their leftovers) in the appearance folder. */
const pictureFiles = () => {
  try { return readdirSync(dirname(wallpaperPath())).filter(n => /wallpaper/.test(n)).sort(); } catch { return []; }
};

/** Make the saved record say what a restored backup would, without touching any file. */
async function restoreRecord(record: Record<string, unknown>) {
  const value = JSON.stringify({ ...defaultAppearance(), ...record });
  await db.insert(appSettings).values({ key: "appearance", value }).onConflictDoUpdate({ target: appSettings.key, set: { value } });
  Appearance.invalidate();
}

describe("the picture's file carries its version", () => {
  test("it is named by the version of the record, and only that file is kept", async () => {
    expect((await upload(PNG)).status).toBe(200);
    const first = Appearance.get().pictureVersion;
    expect(pictureFiles()).toEqual([wallpaperFileName(first)]);
    expect(wallpaperPath()).toBe(wallpaperPath(first));
    expect((await upload(JPEG, "w.jpg", "image/jpeg")).status).toBe(200);
    const second = Appearance.get().pictureVersion;
    expect(second).toBeGreaterThan(first);
    expect(pictureFiles()).toEqual([wallpaperFileName(second)]);
    expect((await stat(wallpaperPath(second))).mode & 0o777).toBe(0o600);
  });

  test("the new file is written beside the old one and the old one goes only after the record is committed", async () => {
    expect((await upload(PNG)).status).toBe(200);
    const old = Appearance.get().pictureVersion;
    const internals = Appearance as unknown as { save(next: unknown): void };
    const real = internals.save.bind(Appearance);
    const seen: { files: string[]; old: Uint8Array } = { files: [], old: new Uint8Array() };
    const save = spyOn(internals, "save").mockImplementationOnce((next: unknown) => {
      // The moment of commit: both pictures exist, and the old one still holds the old bytes.
      seen.files = pictureFiles();
      seen.old = new Uint8Array(readFileSync(wallpaperPath(old)));
      real(next);
    });
    try {
      expect((await upload(JPEG, "w.jpg", "image/jpeg")).status).toBe(200);
    } finally { save.mockRestore(); }
    expect(seen.files).toHaveLength(2);
    expect(seen.files).toContain(wallpaperFileName(old));
    expect(seen.old).toEqual(PNG);
    expect(pictureFiles()).toEqual([wallpaperFileName(Appearance.get().pictureVersion)]);
  });

  test("a failed save leaves the old picture, its address and its bytes untouched, and no new file behind", async () => {
    expect((await upload(PNG)).status).toBe(200);
    const before = await read();
    const files = pictureFiles();
    const save = spyOn(Appearance as unknown as { save(next: unknown): void }, "save").mockImplementationOnce(() => { throw new Error("disk is full"); });
    const quiet = console.error;
    console.error = () => {};
    try {
      expect((await upload(JPEG, "w.jpg", "image/jpeg")).status).toBe(500);
    } finally { console.error = quiet; save.mockRestore(); }
    expect(await read()).toEqual(before);
    expect(pictureFiles()).toEqual(files);
    const res = await get(before.wallpaperUrl!);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
    // And the lock was released: the next change goes through.
    expect((await upload(JPEG, "w.jpg", "image/jpeg")).status).toBe(200);
  });

  test("uploads that arrive together are applied one at a time: one record, one file, and they agree", async () => {
    const pictures = [PNG, JPEG, WEBP].map(bytes => padded(bytes, 64));
    const [a, b, c] = await Promise.all([
      upload(pictures[0]!), upload(pictures[1]!, "w.jpg", "image/jpeg"), upload(pictures[2]!, "w.webp", "image/webp"),
    ]);
    expect([a.status, b.status, c.status]).toEqual([200, 200, 200]);
    const version = Appearance.get().pictureVersion;
    expect(pictureFiles()).toEqual([wallpaperFileName(version)]);
    const served = new Uint8Array(await (await get((await read()).wallpaperUrl!)).arrayBuffer());
    expect(served).toEqual(new Uint8Array(readFileSync(wallpaperPath(version))));
    expect(pictures.some(p => Bun.deepEquals(p, served))).toBe(true);
  });

  test("two pictures never share a version, even when stored in the same millisecond: an address names one picture", async () => {
    const saved = await Promise.all([PNG, JPEG, WEBP].map(bytes => Appearance.setWallpaper(padded(bytes, 64))));
    const versions = saved.map(a => a.pictureVersion);
    expect(new Set(versions).size).toBe(3);
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
    expect(pictureFiles()).toEqual([wallpaperFileName(Appearance.get().pictureVersion)]);
  });

  test("removing takes every picture file, whatever their versions", async () => {
    expect((await upload(PNG)).status).toBe(200);
    await plant(wallpaperPath(7), PNG);
    expect((await admin("/wallpaper", { method: "DELETE" })).status).toBe(200);
    expect(pictureFiles()).toEqual([]);
  });
});

describe("a restored backup", () => {
  test("a record for a version whose file is not there is no picture at all, though another version's file is", async () => {
    // The target already holds a picture of its own (version 111); the backup says version 222.
    await plant(wallpaperPath(111), JPEG);
    await restoreRecord({ wallpaper: true, pictureVersion: 222, version: 222 });
    const view = await read();
    expect(view.wallpaperUrl).toBeNull();
    expect((await get("/api/appearance/wallpaper")).status).toBe(404);
    expect((await get("/api/appearance/wallpaper?v=222")).status).toBe(404);
    expect((await get("/api/appearance/wallpaper?v=111")).status).toBe(404);
    // The settings the backup carried are still honoured.
    expect(view.pages).toEqual({ home: true, files: true, store: true });
  });

  test("the files the record does not name are swept at start-up; the one it names stays", async () => {
    expect((await upload(PNG)).status).toBe(200);
    const kept = wallpaperFileName(Appearance.get().pictureVersion);
    const dir = dirname(wallpaperPath());
    for (const stray of ["wallpaper", "wallpaper-111", ".wallpaper-5.abc.tmp"]) await plant(join(dir, stray), JPEG);
    await plant(join(dir, "notes.txt"), "not ours");
    await Appearance.sweep();
    expect(pictureFiles()).toEqual([kept]);
    expect(readdirSync(dir)).toContain("notes.txt");
    expect(new Uint8Array(await (await get((await read()).wallpaperUrl!)).arrayBuffer())).toEqual(PNG);
    await Bun.file(join(dir, "notes.txt")).delete();
  });

  test("a record with no picture sweeps every file; a folder that is not there is not an error", async () => {
    await plant(wallpaperPath(111), JPEG);
    await restoreRecord({ wallpaper: false });
    await Appearance.sweep();
    expect(pictureFiles()).toEqual([]);
    await Appearance.sweep();
  });

  test("the next upload replaces the stranger's file and the picture is the new one", async () => {
    await plant(wallpaperPath(111), JPEG);
    await restoreRecord({ wallpaper: true, pictureVersion: 222, version: 222 });
    expect((await upload(PNG)).status).toBe(200);
    expect(pictureFiles()).toEqual([wallpaperFileName(Appearance.get().pictureVersion)]);
    expect(new Uint8Array(await (await get((await read()).wallpaperUrl!)).arrayBuffer())).toEqual(PNG);
  });

  test("when the file of the restored version is there it is the picture: a restore of the same picture", async () => {
    expect((await upload(PNG)).status).toBe(200);
    const record = { ...Appearance.get() };
    Appearance.invalidate();
    await restoreRecord(record);
    expect((await read()).wallpaperUrl).toBe(`/api/appearance/wallpaper?v=${record.pictureVersion}`);
  });
});

describe("serving the picture", () => {
  test("the sniffed type, nosniff and a lockdown CSP", async () => {
    // Labelled PNG, really JPEG: served as what the bytes are.
    expect((await upload(JPEG, "b.png", "image/png")).status).toBe(200);
    const url = (await read()).wallpaperUrl!;
    const res = await get(url);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(res.headers.get("content-length")).toBe(String(JPEG.length));
  });

  describe("caching never outlives the session", () => {
    test("private and revalidated on every use, with an ETag naming the version: nothing is kept fresh", async () => {
      expect((await upload(PNG)).status).toBe(200);
      const res = await get((await read()).wallpaperUrl!);
      expect(res.headers.get("cache-control")).toBe("private, no-cache");
      expect(res.headers.get("cache-control")).not.toMatch(/immutable|max-age/);
      expect(res.headers.get("vary")).toBe("Cookie");
      expect(res.headers.get("etag")).toBe(`"wallpaper-${Appearance.get().pictureVersion}"`);
    });

    test("a signed-in revalidation is a 304 with no body, and a stale one gets the picture", async () => {
      expect((await upload(PNG)).status).toBe(200);
      const url = (await read()).wallpaperUrl!;
      const etag = (await get(url)).headers.get("etag")!;
      for (const header of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
        const res = await get(url, { cookie, "if-none-match": header });
        expect(res.status).toBe(304);
        expect(await res.text()).toBe("");
        expect(res.headers.get("etag")).toBe(etag);
        expect(res.headers.get("cache-control")).toBe("private, no-cache");
        expect(res.headers.get("vary")).toBe("Cookie");
      }
      // A `*` or a comma inside one quoted tag is part of that tag, not a wildcard or a list.
      for (const header of ['"a,*,b"', '"*"', `"x,${etag}"`, "W/", "*,"]) {
        expect((await get(url, { cookie, "if-none-match": header })).status).toBe(200);
      }
      const stale = await get(url, { cookie, "if-none-match": '"wallpaper-1"' });
      expect(stale.status).toBe(200);
      expect(new Uint8Array(await stale.arrayBuffer())).toEqual(PNG);
      // A new picture is a new ETag: the old one no longer matches.
      expect((await upload(JPEG, "w.jpg", "image/jpeg")).status).toBe(200);
      expect((await get((await read()).wallpaperUrl!, { cookie, "if-none-match": etag })).status).toBe(200);
    });

    test("signed out, the browser's own cached copy cannot be used: no session is a 401, 304 or not", async () => {
      expect((await upload(PNG)).status).toBe(200);
      const url = (await read()).wallpaperUrl!;
      const etag = (await get(url)).headers.get("etag")!;
      const signedOut: Record<string, string>[] = [{ "if-none-match": etag }, { "if-none-match": "*" }, { cookie: "anpan_session=", "if-none-match": etag }, { cookie: "anpan_session=not-a-token", "if-none-match": etag }];
      for (const headers of signedOut) {
        const res = await get(url, headers);
        expect(res.status).toBe(401);
        expect(res.headers.get("etag")).toBeNull();
      }
    });

    test("after signing out, the very session that fetched the picture is refused, ETag in hand", async () => {
      const own = await loginAs();   // a session of its own, so ending it ends nobody else's
      expect((await upload(PNG)).status).toBe(200);
      const url = (await read()).wallpaperUrl!;
      const first = await get(url, { cookie: own });
      expect(first.status).toBe(200);
      const etag = first.headers.get("etag")!;
      expect((await get(url, { cookie: own, "if-none-match": etag })).status).toBe(304);
      expect((await request("/api/auth/logout", { method: "POST", headers: { cookie: own } })).status).toBe(200);
      expect((await get(url, { cookie: own, "if-none-match": etag })).status).toBe(401);
      expect((await get(url, { cookie: own })).status).toBe(401);
    });

    test("an out-of-date or missing ?v= still gets the current picture, with the current ETag", async () => {
      expect((await upload(PNG)).status).toBe(200);
      const etag = (await get((await read()).wallpaperUrl!)).headers.get("etag");
      for (const url of ["/api/appearance/wallpaper", "/api/appearance/wallpaper?v=1", "/api/appearance/wallpaper?v="]) {
        const res = await get(url);
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("private, no-cache");
        expect(res.headers.get("etag")).toBe(etag);
      }
    });
  });

  describe("another site's page may not embed it", () => {
    test("a cross-site read is refused (403), even with a good session and an ETag", async () => {
      expect((await upload(PNG)).status).toBe(200);
      const url = (await read()).wallpaperUrl!;
      for (const path of ["/api/appearance", url]) {
        for (const value of ["cross-site", "Cross-Site"]) {
          const res = await get(path, { cookie, "sec-fetch-site": value });
          expect(res.status).toBe(403);
          expect(res.headers.get("etag")).toBeNull();
        }
      }
      expect((await get(url, { cookie, "sec-fetch-site": "cross-site", "if-none-match": "*" })).status).toBe(403);
    });

    test("same-origin, same-site and a typed address pass, and so does a request that says nothing (curl, a script)", async () => {
      expect((await upload(PNG)).status).toBe(200);
      const url = (await read()).wallpaperUrl!;
      for (const path of ["/api/appearance", url]) {
        for (const value of ["same-origin", "same-site", "none"]) {
          expect((await get(path, { cookie, "sec-fetch-site": value })).status).toBe(200);
        }
        expect((await get(path, { cookie })).status).toBe(200);
      }
    });

    test("refused before the session is looked at: no 401 to tell a signed-out visitor apart", async () => {
      expect((await get("/api/appearance/wallpaper", { "sec-fetch-site": "cross-site" })).status).toBe(403);
    });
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
