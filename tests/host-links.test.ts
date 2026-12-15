/**
 * Host links: the rows a stack keeps for "when anpan-os is opened at <host>, open <url>".
 *
 * The validator and parser directly, then the routes that save them. Docker is never
 * reached: the stack listing is stubbed, and the compose routes are refused before a job.
 */
import { test, expect, describe, beforeAll, afterEach, afterAll, spyOn } from "bun:test";
import { createApp } from "../src/app";
import { TEST_JWT, loginAs } from "./helpers";
import { checkHostLinks, normalizeLinkHost, normalizeLinkUrl, parseHostLinks, MAX_HOST_LINKS } from "../src/lib/host-links";
import { StackStore } from "../src/stores/stack-store";
import { DockerClient } from "../src/lib/docker";
import { bins, commands } from "../src/lib/commands";

describe("normalizeLinkHost", () => {
  test("accepts hostnames and IPs as location.hostname reports them", () => {
    expect(normalizeLinkHost("anpan.example.com")).toBe("anpan.example.com");
    expect(normalizeLinkHost("  ANPAN.Example.COM ")).toBe("anpan.example.com");
    expect(normalizeLinkHost("nas")).toBe("nas");
    expect(normalizeLinkHost("192.168.1.10")).toBe("192.168.1.10");
    expect(normalizeLinkHost("[::1]")).toBe("[::1]");
    expect(normalizeLinkHost("fe80::1")).toBe("[fe80::1]");
    expect(normalizeLinkHost("bücher.example")).toBe("xn--bcher-kva.example");
  });

  test("refuses a port, scheme, path or userinfo rather than stripping it", () => {
    for (const bad of [
      "", "  ", "anpan.example.com:443", "https://anpan.example.com", "anpan.example.com/",
      "anpan.example.com/x", "user@anpan.example.com", "anpan .example.com", "-bad.example.com",
      "a..b", "[::1]:8080", "[nope]", "192.168.001.010", "1234", "10.0.0", "a%2fb",
    ]) {
      expect(normalizeLinkHost(bad)).toBeNull();
    }
  });

  test("measures an internationalised name in the punycode it becomes", () => {
    // Labels of 24 different CJK characters: 54 characters each in punycode.
    const label = (k: number) => Array.from({ length: 24 }, (_, i) => String.fromCodePoint(0x4e00 + k * 1000 + i * 37)).join("");
    const name = (labels: number) => Array.from({ length: labels }, (_, k) => label(k)).join(".");
    expect(normalizeLinkHost(name(4))?.length).toBe(219);
    // Five: 124 characters typed, 274 as punycode, past the 253 a hostname may have.
    expect(name(5).length).toBe(124);
    expect(normalizeLinkHost(name(5))).toBeNull();
  });
});

describe("normalizeLinkUrl", () => {
  test("accepts absolute http(s) URLs", () => {
    expect(normalizeLinkUrl("https://jellyfin.example.com")).toBe("https://jellyfin.example.com/");
    expect(normalizeLinkUrl(" http://192.168.1.10:8096/web?x=1#y ")).toBe("http://192.168.1.10:8096/web?x=1#y");
  });

  test("refuses other schemes, relative URLs and userinfo", () => {
    for (const bad of ["", "jellyfin.example.com", "/web", "javascript:alert(1)", "ftp://x.example.com/",
      "https://good.example.com@evil.example.com/", "https://u:p@x.example.com/", "http://", `https://x.example.com/${"a".repeat(2100)}`]) {
      expect(normalizeLinkUrl(bad)).toBeNull();
    }
  });

  test("the length limit is on the normalised URL, which is what is stored", () => {
    // 258 characters as typed; each 中 is percent-encoded to 9, so 2178 once normalised.
    const typed = `https://x.example/${"中".repeat(240)}`;
    expect(typed.length).toBeLessThan(2048);
    expect(normalizeLinkUrl(typed)).toBeNull();
    expect(checkHostLinks([{ host: "nas.lan", url: typed }]).ok).toBe(false);
    expect(normalizeLinkUrl(`https://x.example/${"中".repeat(200)}`)).not.toBeNull();
  });
});

describe("checkHostLinks", () => {
  test("stores normalised rows as JSON, and nothing as null", () => {
    expect(checkHostLinks(null)).toEqual({ ok: true, value: null });
    expect(checkHostLinks([])).toEqual({ ok: true, value: null });
    const r = checkHostLinks([{ host: " Anpan.Example.com ", url: "https://jf.example.com" }]);
    expect(r).toEqual({ ok: true, value: JSON.stringify([{ host: "anpan.example.com", url: "https://jf.example.com/" }]) });
  });

  test("names the row it refuses", () => {
    const host = checkHostLinks([{ host: "a.example.com", url: "https://x.example.com/" }, { host: "a.example.com:80", url: "https://x.example.com/" }]);
    expect(host.ok).toBe(false);
    if (!host.ok) expect(host.error).toContain("Host link 2");
    const url = checkHostLinks([{ host: "a.example.com", url: "x.example.com" }]);
    expect(!url.ok && url.error).toContain("http:// or https://");
  });

  test("refuses a host listed twice, since only the first would be used", () => {
    const r = checkHostLinks([{ host: "nas.lan", url: "http://a.lan/" }, { host: "NAS.lan", url: "http://b.lan/" }]);
    expect(!r.ok && r.error).toContain("already in link 1");
  });

  test(`refuses more than ${MAX_HOST_LINKS} rows`, () => {
    const rows = Array.from({ length: MAX_HOST_LINKS + 1 }, (_, i) => ({ host: `h${i}.lan`, url: "http://x.lan/" }));
    expect(checkHostLinks(rows).ok).toBe(false);
    expect(checkHostLinks(rows.slice(0, MAX_HOST_LINKS)).ok).toBe(true);
  });
});

describe("parseHostLinks", () => {
  test("bad JSON or a non-array is no rows", () => {
    expect(parseHostLinks(null)).toEqual([]);
    expect(parseHostLinks("")).toEqual([]);
    expect(parseHostLinks("{nope")).toEqual([]);
    expect(parseHostLinks('{"host":"a","url":"http://a/"}')).toEqual([]);
  });

  test("bad rows are dropped one by one", () => {
    const stored = JSON.stringify([
      { host: "a.lan", url: "javascript:alert(1)" },
      { host: "b.lan:80", url: "http://b.lan/" },
      "c.lan",
      { host: "D.lan", url: "http://d.lan" },
    ]);
    expect(parseHostLinks(stored)).toEqual([{ host: "d.lan", url: "http://d.lan/" }]);
  });
});

// ─── Routes ─────────────────────────────────────────────────────────────────

const app = createApp(TEST_JWT);
let cookie = "";
const STACK = "hl-route";

async function call(method: string, path: string, body?: unknown) {
  const res = await app.handle(new Request(`http://localhost${path}`, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  return { status: res.status, body: await res.json().catch(() => null) as Record<string, unknown> | null };
}

const spies: Array<{ mockRestore: () => void }> = [];
beforeAll(async () => {
  cookie = await loginAs();
  await StackStore.upsert({ id: STACK });
});
afterEach(() => { while (spies.length) spies.pop()!.mockRestore(); });
afterAll(async () => { await StackStore.delete(STACK); });

describe("PATCH /api/docker/stacks/:name", () => {
  test("saves rows normalised and returns them parsed", async () => {
    const res = await call("PATCH", `/api/docker/stacks/${STACK}`, {
      hostLinks: [{ host: "Anpan.Example.com", url: "https://jf.example.com" }],
    });
    expect(res.status).toBe(200);
    expect(res.body?.hostLinks).toEqual([{ host: "anpan.example.com", url: "https://jf.example.com/" }]);
    expect((await StackStore.findById(STACK))?.hostLinks)
      .toBe(JSON.stringify([{ host: "anpan.example.com", url: "https://jf.example.com/" }]));
  });

  test("a patch without hostLinks leaves them alone", async () => {
    await StackStore.updateMeta(STACK, { hostLinks: JSON.stringify([{ host: "anpan.example.com", url: "https://jf.example.com/" }]) });
    const res = await call("PATCH", `/api/docker/stacks/${STACK}`, { note: "hi" });
    expect(res.status).toBe(200);
    expect(res.body?.hostLinks).toEqual([{ host: "anpan.example.com", url: "https://jf.example.com/" }]);
  });

  test("a bad row is a 400 naming it, and nothing is saved", async () => {
    const before = JSON.stringify([{ host: "nas.lan", url: "http://nas.lan:8096/" }]);
    await StackStore.updateMeta(STACK, { hostLinks: before, note: "hi" });
    for (const hostLinks of [
      [{ host: "anpan.example.com:443", url: "https://jf.example.com/" }],
      [{ host: "anpan.example.com", url: "jf.example.com" }],
      [{ host: "anpan.example.com", url: "javascript:alert(1)" }],
      Array.from({ length: MAX_HOST_LINKS + 1 }, (_, i) => ({ host: `h${i}.lan`, url: "http://x.lan/" })),
    ]) {
      const res = await call("PATCH", `/api/docker/stacks/${STACK}`, { hostLinks, note: "not saved" });
      expect(res.status).toBe(400);
      expect(String(res.body?.error)).toMatch(/Host link|At most/);
    }
    const row = await StackStore.findById(STACK);
    expect(row?.hostLinks).toBe(before);
    expect(row?.note).toBe("hi");
  });

  test("a malformed body is refused by the schema", async () => {
    expect((await call("PATCH", `/api/docker/stacks/${STACK}`, { hostLinks: "anpan.example.com" })).status).toBe(422);
    expect((await call("PATCH", `/api/docker/stacks/${STACK}`, { hostLinks: [{ host: "a.lan" }] })).status).toBe(422);
  });

  test("null or [] clears them", async () => {
    expect((await call("PATCH", `/api/docker/stacks/${STACK}`, { hostLinks: [] })).body?.hostLinks).toEqual([]);
    expect((await StackStore.findById(STACK))?.hostLinks).toBeNull();
    await call("PATCH", `/api/docker/stacks/${STACK}`, { hostLinks: [{ host: "nas.lan", url: "http://nas.lan:8096/" }] });
    expect((await call("PATCH", `/api/docker/stacks/${STACK}`, { hostLinks: null })).body?.hostLinks).toEqual([]);
    expect((await StackStore.findById(STACK))?.hostLinks).toBeNull();
  });
});

describe("GET /api/docker/stacks", () => {
  test("returns rows parsed, and a corrupt column as no rows", async () => {
    spies.push(spyOn(DockerClient, "listStacks").mockResolvedValue({
      ok: true, data: [{ name: STACK, services: [], state: "running" }],
    } as Awaited<ReturnType<typeof DockerClient.listStacks>>));

    await StackStore.updateMeta(STACK, { hostLinks: JSON.stringify([{ host: "nas.lan", url: "http://nas.lan:8096/" }]) });
    let res = await call("GET", "/api/docker/stacks");
    expect(res.status).toBe(200);
    const meta = (body: unknown) => (body as Array<{ name: string; meta: { hostLinks: unknown } }>).find(s => s.name === STACK)?.meta;
    expect(meta(res.body)?.hostLinks).toEqual([{ host: "nas.lan", url: "http://nas.lan:8096/" }]);

    await StackStore.updateMeta(STACK, { hostLinks: "{not json" });
    res = await call("GET", "/api/docker/stacks");
    expect(meta(res.body)?.hostLinks).toEqual([]);
    await StackStore.updateMeta(STACK, { hostLinks: null });
  });
});

describe("compose install and redeploy", () => {
  // The Docker check runs before the handler; without a docker binary it answers 503 first.
  test.skipIf(!bins.docker)("a bad host link is a 400 before any job starts", async () => {
    spies.push(spyOn(commands, "isAvailable").mockResolvedValue(true));
    const meta = { title: "x", hostLinks: [{ host: "https://anpan.example.com", url: "https://jf.example.com/" }] };
    const content = "services:\n  web:\n    image: nginx:alpine";

    const install = await call("POST", "/api/compose/stacks", { name: "hl-new", content, meta });
    expect(install.status).toBe(400);
    expect(String(install.body?.error)).toContain("Host link 1");

    const redeploy = await call("PUT", `/api/compose/stacks/${STACK}/file`, { content, meta });
    expect(redeploy.status).toBe(400);
  });
});
