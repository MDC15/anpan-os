import { test, expect, describe, beforeAll, afterAll, afterEach } from "bun:test";
import { eq } from "drizzle-orm";
import { hostname } from "node:os";
import { readdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { createApp } from "../src/app";
import { db } from "../src/db/index";
import { apiKeys, appSettings, users } from "../src/db/schema";
import { UserStore } from "../src/stores/user-store";
import { Branding, brandingImagePath, checkImage, checkTitle, machineNameOf, parseBranding } from "../src/lib/branding";
import { API_KEY_SCOPES, keyMayAccess } from "../src/lib/api-key-scope";
import { toolsFor } from "../src/lib/mcp-tools";
import { BACKGROUND_MAX_BYTES, BRANDING_TITLE_MAX, LOGO_MAX_BYTES } from "../src/constants/branding";
import { TEST_JWT, extractCookie, formInit, loginAs } from "./helpers";

/**
 * The login screen's branding: the public read the sign-in page uses, the admin routes that
 * change it (browser session only, never an API key), and the files behind it. The image files
 * go under RUNTIME_CONFIG_DIR, which tests/preload.ts points at a throwaway folder.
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

type Kind = "logo" | "background";
let cookie = "";

const admin = (path: string, init: RequestInit = {}) =>
  request(`/api/settings/branding${path}`, { ...init, headers: { cookie, ...(init.headers ?? {}) } });

async function upload(kind: Kind, bytes: Uint8Array<ArrayBuffer>, name = `${kind}.png`, type = "image/png", headers: Record<string, string> = { cookie }) {
  const form = new FormData();
  form.append("file", new File([bytes], name, { type }));
  return request(`/api/settings/branding/${kind}`, { method: "PUT", ...await formInit(form, headers) });
}

const setTitle = (title: unknown) =>
  admin("", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) });

const publicRead = async () => await (await request("/api/branding")).json() as { title: string; logoUrl: string | null; backgroundUrl: string | null };

/** Back to a server that never saw branding: no title, no images. */
async function reset() {
  await Branding.removeImage("logo");
  await Branding.removeImage("background");
  await Branding.setTitle("");
  await Branding.setCard(100, false);
}

beforeAll(async () => {
  cookie = await loginAs();
  await reset();
});
afterAll(async () => {
  await reset();
  await db.delete(appSettings).where(eq(appSettings.key, "branding"));
  Branding.invalidate();
});
afterEach(reset);

describe("the public read", () => {
  test("answers without a session with the default title and no images", async () => {
    const res = await request("/api/branding");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ title: "anpan-os", logoUrl: null, backgroundUrl: null, cardOpacity: 100, cardBlur: false });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("returns only the title, the two image addresses and the card's look, whatever is stored", async () => {
    await setTitle("ser8");
    expect((await upload("logo", PNG)).status).toBe(200);
    expect((await upload("background", JPEG, "b.jpg", "image/jpeg")).status).toBe(200);
    const body = await publicRead();
    expect(Object.keys(body).sort()).toEqual(["backgroundUrl", "cardBlur", "cardOpacity", "logoUrl", "title"]);
    expect(body.title).toBe("ser8");
    expect(body.logoUrl).toMatch(/^\/api\/branding\/logo\?v=\d+$/);
    expect(body.backgroundUrl).toMatch(/^\/api\/branding\/background\?v=\d+$/);
  });

  test("never announces the machine's name unless the admin saved it", async () => {
    const raw = await (await request("/api/branding")).text();
    expect(Branding.get().title).toBe("");
    expect(raw).not.toContain(hostname());
  });

  test("is not judged by a Bearer credential: a bad one does not matter", async () => {
    const res = await request("/api/branding", { headers: { authorization: "Bearer anpan_nope_nope" } });
    expect(res.status).toBe(200);
  });

  test("an unknown path under it is a 404, not a page", async () => {
    expect((await request("/api/branding/secret")).status).toBe(404);
  });

  test("an image advertised only while its file exists", async () => {
    expect((await upload("logo", PNG)).status).toBe(200);
    expect((await publicRead()).logoUrl).not.toBeNull();
    // A restored backup brings the record but not the files.
    await Bun.file(brandingImagePath("logo")).delete();
    expect((await publicRead()).logoUrl).toBeNull();
    expect((await request("/api/branding/logo")).status).toBe(404);
  });
});

describe("the title", () => {
  test("is trimmed, shown publicly, and blank returns to the default", async () => {
    expect((await setTitle("  ser8  ")).status).toBe(200);
    expect(Branding.get().title).toBe("ser8");
    expect((await publicRead()).title).toBe("ser8");
    expect((await setTitle("   ")).status).toBe(200);
    expect((await publicRead()).title).toBe("anpan-os");
    const view = await (await admin("")).json() as { customTitle: string };
    expect(view.customTitle).toBe("");
  });

  test("60 characters is allowed, 61 is refused with a message and nothing changes", async () => {
    expect((await setTitle("a".repeat(60))).status).toBe(200);
    const res = await setTitle("b".repeat(61));
    expect(res.status).toBe(422);
    expect((await res.json() as { error: string }).error).toContain("60");
    expect((await publicRead()).title).toBe("a".repeat(60));
  });

  test("counts characters, not UTF-16 units: sixty emoji fit", async () => {
    expect((await setTitle("🥐".repeat(60))).status).toBe(200);
    expect((await setTitle("🥐".repeat(61))).status).toBe(422);
  });

  test("control characters and line breaks are refused", async () => {
    for (const bad of ["a\nb", "a\tb", "a\u0000b", "a\u2028b", "\u001b[31mred"]) {
      expect((await setTitle(bad)).status).toBe(422);
    }
    expect((await publicRead()).title).toBe("anpan-os");
  });

  test("anything but a string is a 422", async () => {
    expect((await setTitle(7)).status).toBe(422);
    expect((await admin("", { method: "PUT", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(422);
  });

  test("checkTitle: HTML is stored as text, never interpreted", () => {
    expect(checkTitle("<b>x</b>")).toEqual({ ok: true, title: "<b>x</b>" });
  });
});

describe("this machine's name", () => {
  test("is offered to the admin and applied to nothing", async () => {
    const view = await (await admin("")).json() as { machineName: string; customTitle: string; defaultTitle: string; titleMax: number };
    expect(view.machineName).toBe(machineNameOf(hostname()));
    expect(view.customTitle).toBe("");
    expect(view.defaultTitle).toBe("anpan-os");
    expect(view.titleMax).toBe(BRANDING_TITLE_MAX);
  });

  test("machineNameOf drops a trailing .local, trims, and respects the title limit", () => {
    expect(machineNameOf("m4mini.local")).toBe("m4mini");
    expect(machineNameOf("Ser8.LOCAL")).toBe("Ser8");
    expect(machineNameOf("  ser8  ")).toBe("ser8");
    expect(machineNameOf("my.local.box")).toBe("my.local.box");
    expect(machineNameOf("local")).toBe("local");
    expect(machineNameOf("a\nb")).toBe("ab");
    expect([...machineNameOf("x".repeat(100))]).toHaveLength(BRANDING_TITLE_MAX);
    expect(machineNameOf("")).toBe("");
  });
});

describe("uploads", () => {
  test.each(["logo", "background"] as Kind[])("%s: PNG, JPEG and WebP are accepted by their bytes", async kind => {
    for (const [bytes, type] of [[PNG, "image/png"], [JPEG, "image/jpeg"], [WEBP, "image/webp"]] as const) {
      // Named and labelled as a PNG each time: only the bytes decide.
      expect((await upload(kind, padded(bytes, bytes.length), "x.png", "image/png")).status).toBe(200);
      const served = await request(`/api/branding/${kind}`);
      expect(served.headers.get("content-type")).toBe(type);
    }
  });

  test.each(["logo", "background"] as Kind[])("%s: SVG, HTML, GIF and text are refused, however they are labelled", async kind => {
    for (const [bytes, name, type] of [
      [SVG, "a.svg", "image/svg+xml"],
      [SVG, "a.png", "image/png"],
      [HTML, "a.png", "image/png"],
      [HTML, "a.html", "text/html"],
      [GIF, "a.gif", "image/gif"],
      [new TextEncoder().encode("hello"), "a.png", "image/png"],
      [new Uint8Array(0), "a.png", "image/png"],
    ] as const) {
      const res = await upload(kind, bytes as Uint8Array<ArrayBuffer>, name, type);
      expect([422, 400]).toContain(res.status);
      expect(res.status).not.toBe(200);
    }
    expect((await publicRead())[`${kind}Url`]).toBeNull();
    expect((await request(`/api/branding/${kind}`)).status).toBe(404);
  });

  test("the refusal says what is wrong", async () => {
    const res = await upload("logo", SVG, "a.png", "image/png");
    expect(res.status).toBe(422);
    expect((await res.json() as { error: string }).error).toBe("The file is not a PNG, JPEG or WebP image");
  });

  test("a logo may be exactly 1 MB, and not a byte more", async () => {
    expect((await upload("logo", padded(PNG, LOGO_MAX_BYTES))).status).toBe(200);
    const res = await upload("logo", padded(JPEG, LOGO_MAX_BYTES + 1), "big.jpg", "image/jpeg");
    expect(res.status).toBe(413);
    expect((await res.json() as { error: string }).error).toBe("The logo is larger than 1 MB");
    // The refused file replaced nothing.
    expect(new Uint8Array(await (await request("/api/branding/logo")).arrayBuffer()).length).toBe(LOGO_MAX_BYTES);
    expect((await request("/api/branding/logo")).headers.get("content-type")).toBe("image/png");
  });

  test("a background may be exactly 5 MB, and not a byte more", async () => {
    expect((await upload("background", padded(JPEG, BACKGROUND_MAX_BYTES), "b.jpg", "image/jpeg")).status).toBe(200);
    const res = await upload("background", padded(PNG, BACKGROUND_MAX_BYTES + 1));
    expect(res.status).toBe(413);
    expect((await res.json() as { error: string }).error).toBe("The background image is larger than 5 MB");
  });

  test("checkImage judges the bytes and the size, in that order of importance", () => {
    expect(checkImage("logo", PNG)).toEqual({ ok: true, type: "image/png" });
    expect(checkImage("logo", SVG)).toMatchObject({ ok: false, refusal: { status: 422 } });
    expect(checkImage("logo", padded(PNG, LOGO_MAX_BYTES + 1))).toMatchObject({ ok: false, refusal: { status: 413 } });
    expect(checkImage("background", padded(PNG, LOGO_MAX_BYTES + 1))).toMatchObject({ ok: true });
  });

  test("the file is private, written whole, and leaves no temporary file behind", async () => {
    expect((await upload("logo", PNG)).status).toBe(200);
    const path = brandingImagePath("logo");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);
    expect((await readdir(dirname(path))).filter(n => n.endsWith(".tmp"))).toEqual([]);
  });

  test("a refused replacement keeps the old image and its URL", async () => {
    expect((await upload("logo", PNG)).status).toBe(200);
    const before = await publicRead();
    expect((await upload("logo", SVG)).status).toBe(422);
    expect(await publicRead()).toEqual(before);
    expect(new Uint8Array(await (await request("/api/branding/logo")).arrayBuffer())).toEqual(PNG);
  });

  test("a replacement serves the new bytes under a new version", async () => {
    expect((await upload("logo", PNG)).status).toBe(200);
    const first = (await publicRead()).logoUrl!;
    expect((await upload("logo", JPEG, "l.jpg", "image/jpeg")).status).toBe(200);
    const second = (await publicRead()).logoUrl!;
    expect(second).not.toBe(first);
    expect(new Uint8Array(await (await request(second)).arrayBuffer())).toEqual(JPEG);
  });

  test("the version changes on every change", async () => {
    const seen = [Branding.get().version];
    await setTitle("one"); seen.push(Branding.get().version);
    await upload("logo", PNG); seen.push(Branding.get().version);
    await upload("background", PNG); seen.push(Branding.get().version);
    await admin("/logo", { method: "DELETE" }); seen.push(Branding.get().version);
    await setTitle("two"); seen.push(Branding.get().version);
    for (let i = 1; i < seen.length; i++) expect(seen[i]!).toBeGreaterThan(seen[i - 1]!);
  });
});

describe("serving the images", () => {
  test("the sniffed type, nosniff, a lockdown CSP, and a year's caching for the current version", async () => {
    // Labelled PNG, really JPEG: served as what the bytes are.
    expect((await upload("background", JPEG, "b.png", "image/png")).status).toBe(200);
    const url = (await publicRead()).backgroundUrl!;
    const res = await request(url);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(res.headers.get("content-length")).toBe(String(JPEG.length));
  });

  test("a missing or out-of-date version gets the file but is never cached for good", async () => {
    expect((await upload("logo", PNG)).status).toBe(200);
    for (const url of ["/api/branding/logo", "/api/branding/logo?v=1", "/api/branding/logo?v="]) {
      const res = await request(url);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-cache");
    }
  });

  test("answers without a session, and with a bad Bearer credential", async () => {
    expect((await upload("logo", PNG)).status).toBe(200);
    const url = (await publicRead()).logoUrl!;
    expect((await request(url)).status).toBe(200);
    expect((await request(url, { headers: { authorization: "Bearer anpan_x_y" } })).status).toBe(200);
  });

  test("404 JSON when there is none", async () => {
    for (const kind of ["logo", "background"]) {
      const res = await request(`/api/branding/${kind}`);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "No image" });
    }
  });

  test("a stored file that is no longer an image is not served", async () => {
    expect((await upload("logo", PNG)).status).toBe(200);
    await Bun.write(brandingImagePath("logo"), SVG);
    expect((await request("/api/branding/logo")).status).toBe(404);
  });
});

describe("removing", () => {
  test.each(["logo", "background"] as Kind[])("%s: deletes the file, the URL and the route's answer", async kind => {
    expect((await upload(kind, PNG)).status).toBe(200);
    expect(await Bun.file(brandingImagePath(kind)).exists()).toBe(true);
    const res = await admin(`/${kind}`, { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(await Bun.file(brandingImagePath(kind)).exists()).toBe(false);
    expect((await publicRead())[`${kind}Url`]).toBeNull();
    expect((await request(`/api/branding/${kind}`)).status).toBe(404);
    // Removing what is not there is not an error.
    expect((await admin(`/${kind}`, { method: "DELETE" })).status).toBe(200);
  });

  test("removing one leaves the other", async () => {
    await upload("logo", PNG);
    await upload("background", PNG);
    await admin("/logo", { method: "DELETE" });
    const body = await publicRead();
    expect(body.logoUrl).toBeNull();
    expect(body.backgroundUrl).not.toBeNull();
  });
});

describe("the settings view is one snapshot", () => {
  test("publicView of a record describes that record, even if the saved one has moved on", async () => {
    await setTitle("before");
    const snapshot = Branding.get();
    await setTitle("after");
    const view = await Branding.publicView(snapshot);
    expect(view.title).toBe("before");
    expect(Branding.get().title).toBe("after");
  });
});

describe("the settings view's version", () => {
  const read = async () => (await (await admin("")).json()) as { version?: number };

  test("rises with every change, so a page can tell an older answer from a newer one", async () => {
    const first = (await read()).version;
    expect(typeof first).toBe("number");
    await setTitle("one");
    const second = (await read()).version!;
    expect(second).toBeGreaterThan(first!);
    const upload1 = await (await upload("logo", PNG)).json() as { version?: number };
    expect(upload1.version).toBeGreaterThan(second);
    await setTitle("two");
    expect((await read()).version).toBeGreaterThan(upload1.version!);
  });
});

describe("the card's opacity", () => {
  const setOpacity = (opacity: unknown, blur?: boolean) =>
    admin("/card", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ opacity, blur }) });
  type Card = { cardOpacity?: number; cardBlur?: boolean };

  test("is set by an admin and read by everyone: solid and unblurred by default", async () => {
    expect(await publicRead() as Card).toMatchObject({ cardOpacity: 100, cardBlur: false });
    const res = await setOpacity(45, true);
    expect(res.status).toBe(200);
    expect(await publicRead() as Card).toMatchObject({ cardOpacity: 45, cardBlur: true });
    // Fully see-through is allowed, and the blur is off unless asked for.
    expect((await setOpacity(0)).status).toBe(200);
    expect(await publicRead() as Card).toMatchObject({ cardOpacity: 0, cardBlur: false });
  });

  test("only a whole percentage from 0 to 100 is taken", async () => {
    for (const bad of [101, 55.5, -5]) {
      const res = await setOpacity(bad);
      expect(res.status).toBe(422);
    }
    expect(Branding.get().cardOpacity).toBe(100);
  });
});

describe("the stored record", () => {
  test("a damaged value is the defaults, field by field", () => {
    const quiet = console.warn;
    console.warn = () => {};
    try {
      expect(parseBranding("not json")).toEqual({ title: "", logo: false, background: false, version: 0, cardOpacity: 100, cardBlur: false });
    } finally { console.warn = quiet; }
    expect(parseBranding(null).title).toBe("");
    expect(parseBranding("[1]").title).toBe("");
    expect(parseBranding(JSON.stringify({ title: 5, logo: "yes", background: true, version: -3, cardOpacity: 107, cardBlur: "yes" })))
      .toEqual({ title: "", logo: false, background: true, version: 0, cardOpacity: 100, cardBlur: false });
    // A title that breaks the rules is not served even if someone wrote it into the database.
    expect(parseBranding(JSON.stringify({ title: "a\nb" })).title).toBe("");
    expect(parseBranding(JSON.stringify({ title: "x".repeat(61) })).title).toBe("");
  });
});

describe("who may change it", () => {
  const adminRequests: Array<[string, string]> = [
    ["GET", ""], ["PUT", ""], ["PUT", "/card"],
    ["PUT", "/logo"], ["DELETE", "/logo"],
    ["PUT", "/background"], ["DELETE", "/background"],
  ];

  /** Each admin route with whatever body it takes, so a refusal is not just a validation error. */
  function call(method: string, suffix: string, headers: Record<string, string>) {
    const path = `/api/settings/branding${suffix}`;
    if (method === "PUT" && suffix === "") {
      return request(path, { method, headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ title: "hacked" }) });
    }
    if (method === "PUT" && suffix === "/card") {
      return request(path, { method, headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ opacity: 30 }) });
    }
    if (method === "PUT") {
      const form = new FormData();
      form.append("file", new File([PNG], "x.png", { type: "image/png" }));
      return request(path, { method, headers, body: form });
    }
    return request(path, { method, headers });
  }

  test("no session: 401 on every admin route, and nothing changes", async () => {
    for (const [method, suffix] of adminRequests) {
      expect((await call(method, suffix, {})).status).toBe(401);
    }
    expect(Branding.get().title).toBe("");
    expect(await Bun.file(brandingImagePath("logo")).exists()).toBe(false);
  });

  test("a cross-site request with a good session is refused", async () => {
    const res = await call("PUT", "", { cookie, origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(Branding.get().title).toBe("");
  });

  describe("an API key, of any scope", () => {
    const username = `brand-${crypto.randomUUID().slice(0, 8)}`;
    const password = "branding-password-1";
    let userCookie = "";
    let userId = 0;
    const keys = {} as Record<string, string>;

    beforeAll(async () => {
      const user = await UserStore.create(username, password);
      userId = user.id;
      const login = await request("/api/auth/login", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password }),
      });
      userCookie = extractCookie(login).cookie;
      for (const scope of API_KEY_SCOPES) {
        const minted = await request("/api/api-keys", {
          method: "POST",
          headers: { cookie: userCookie, "content-type": "application/json" },
          body: JSON.stringify({ name: `brand-${scope}`, scope, expiresInDays: null, password }),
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

    test("is refused (403) on every admin route, alone and beside a valid session", async () => {
      for (const scope of API_KEY_SCOPES) {
        const auth = { authorization: `Bearer ${keys[scope]}` };
        for (const [method, suffix] of adminRequests) {
          expect((await call(method, suffix, auth)).status).toBe(403);
          expect((await call(method, suffix, { ...auth, cookie })).status).toBe(403);
        }
      }
      // None of it changed anything.
      expect(Branding.get().title).toBe("");
      expect(Branding.get().logo).toBe(false);
      expect(Branding.get().background).toBe(false);
    });

    test("the scope table says no key at all may reach /api/settings", () => {
      for (const scope of API_KEY_SCOPES) {
        for (const [method, suffix] of adminRequests) {
          expect(keyMayAccess(scope, method, `/api/settings/branding${suffix}`)).toBe(false);
        }
      }
    });

    test("the public read still works with a key, and gives it nothing more", async () => {
      const res = await request("/api/branding", { headers: { authorization: `Bearer ${keys.read}` } });
      expect(res.status).toBe(200);
      expect(Object.keys(await res.json() as object).sort()).toEqual(["backgroundUrl", "cardBlur", "cardOpacity", "logoUrl", "title"]);
    });
  });
});

describe("what agents and the API document are told", () => {
  test("the MCP tools have nothing to do with branding or settings", () => {
    for (const scope of API_KEY_SCOPES) {
      expect(toolsFor(scope).filter(name => /brand|login|setting|title|logo/i.test(name))).toEqual([]);
    }
  });
});
