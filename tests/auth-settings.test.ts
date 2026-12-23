import { test, expect, describe, beforeAll, afterAll, beforeEach, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { db } from "../src/db/index";
import { oidcLinks, passkeys, sessions, users } from "../src/db/schema";
import {
  AuthSettings, DEFAULT_OIDC_LABEL, applyInput, defaultAuthSettings, issuerProblem, oidcVerified, parseStored,
  secretFingerprint, settingsProblem, waysIn,
} from "../src/lib/auth-settings";
import type { AuthSettingsInput, GuardContext, StoredAuthSettings } from "../src/lib/auth-settings";
import { hostnameOfHost, isLocalRequest, isPrivateAddress } from "../src/lib/request-locality";
import { base32Decode, hotp, newRecoveryCodes, newTotpSecret, stepAt } from "../src/lib/totp";
import { PasskeyStore } from "../src/stores/passkey-store";
import { TwoFactorStore } from "../src/stores/two-factor-store";
import { UserStore } from "../src/stores/user-store";
import { TEST_JWT } from "./helpers";
import { savedSignInChoices, signInOptionsFor, type AuthSettingsView } from "../src/public/app/lib/sign-in-options";

/**
 * Server settings → Authentication: deciding what counts as the local network, the settings'
 * rules and the lockout guard, and what each setting does to the sign-in routes.
 */

// ─── The local network ───────────────────────────────────────────────────────

describe("isLocalRequest", () => {
  const local = (host: string | null, peer: string | null, headers: Record<string, string> = {}) =>
    isLocalRequest({ host, peer, headers: new Headers(headers) });

  test("a LAN browser at the IP, localhost or a .local name, straight to the socket", () => {
    expect(local("192.168.1.20:5000", "192.168.1.31")).toBe(true);
    expect(local("10.0.0.2", "10.0.0.9")).toBe(true);
    expect(local("[::1]:5000", "::1")).toBe(true);
    expect(local("[fe80::1]:5000", "fe80::abcd%eth0")).toBe(true);
    expect(local("localhost:5000", "127.0.0.1")).toBe(true);
    expect(local("nas.local", "::ffff:192.168.1.31")).toBe(true);
    expect(local("NAS.Local.", "172.16.4.4")).toBe(true);
  });

  test("never by Host alone: the socket peer must be private too", () => {
    expect(local("192.168.1.20:5000", "203.0.113.9")).toBe(false);     // port-forwarded from outside
    expect(local("192.168.1.20:5000", "::ffff:8.8.8.8")).toBe(false);
    expect(local("192.168.1.20:5000", "2001:db8::1")).toBe(false);
    expect(local("192.168.1.20:5000", null)).toBe(false);              // no socket (in-process)
  });

  test("never by the peer alone: a public name is the reverse proxy's, not the LAN's", () => {
    expect(local("anpan.decky.win", "172.28.0.2")).toBe(false);
    expect(local("192.168.1.20.nip.io", "192.168.1.31")).toBe(false);
    expect(local(null, "192.168.1.31")).toBe(false);
    expect(local("", "192.168.1.31")).toBe(false);
    expect(local("evil.example/x", "192.168.1.31")).toBe(false);
    expect(local("user@192.168.1.20", "192.168.1.31")).toBe(false);
  });

  test("any proxy header makes it remote, even with a local Host and peer", () => {
    for (const name of ["x-forwarded-for", "x-real-ip", "forwarded", "x-forwarded-host"]) {
      expect(local("192.168.1.20:5000", "172.28.0.2", { [name]: "192.168.1.31" })).toBe(false);
      expect(local("192.168.1.20:5000", "172.28.0.2", { [name]: "" })).toBe(false);
    }
    // NPM as deployed: public name, docker peer, X-Forwarded-For.
    expect(local("anpan.decky.win", "172.28.0.2", { "x-forwarded-for": "198.51.100.7", "x-real-ip": "198.51.100.7" })).toBe(false);
  });
});

describe("isPrivateAddress", () => {
  test("loopback and private ranges, in every spelling a socket reports", () => {
    for (const a of ["127.0.0.1", "127.255.0.9", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1",
      "::1", "0:0:0:0:0:0:0:1", "fc00::1", "fd12:3456::1", "fe80::1", "febf::1", "fe80::1%en0",
      "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:c0a8:0101", "::FFFF:192.168.1.1"]) {
      expect([a, isPrivateAddress(a)]).toEqual([a, true]);
    }
  });

  test("everything else, and anything that is not an address", () => {
    for (const a of ["8.8.8.8", "172.15.0.1", "172.32.0.1", "192.169.0.1", "11.0.0.1", "169.254.1.1",
      "2001:db8::1", "fec0::1", "::ffff:8.8.8.8", "::", "::2", "::127.0.0.1", "localhost", "", "1.2.3", "garbage"]) {
      expect([a, isPrivateAddress(a)]).toEqual([a, false]);
    }
  });
});

test("hostnameOfHost", () => {
  expect(hostnameOfHost("192.168.1.2:5000")).toBe("192.168.1.2");
  expect(hostnameOfHost("[::1]:5000")).toBe("::1");
  expect(hostnameOfHost("Example.COM.")).toBe("example.com");
  expect(hostnameOfHost("0x7f.1")).toBe("127.0.0.1");
  expect(hostnameOfHost(" a b ")).toBeNull();
  expect(hostnameOfHost("a/b")).toBeNull();
  expect(hostnameOfHost(null)).toBeNull();
});

// ─── The settings' rules ─────────────────────────────────────────────────────

const ISSUER = "https://id.example.com";
const input = (over: Partial<AuthSettingsInput> = {}, oidc: Partial<AuthSettingsInput["oidc"]> = {}): AuthSettingsInput => ({
  passwordScope: "everywhere", passkeys: true, requireTwoFactor: false,
  ...over,
  oidc: { enabled: false, issuer: ISSUER, clientId: "anpan", label: "", ...oidc },
});
const ctx = (over: Partial<GuardContext> = {}): GuardContext => ({
  local: false, hostname: "anpan.example.com", hasTotp: false, passkeyHosts: [], oidcLinksAt: () => 0,
  locks: { password: false, passkeys: false }, ...over,
});
const verifiedSettings = (): StoredAuthSettings => {
  const s = defaultAuthSettings();
  return { ...s, oidc: { ...s.oidc, issuer: ISSUER, clientId: "anpan", clientSecret: "old", verified: { issuer: ISSUER, clientId: "anpan", secret: secretFingerprint("old"), at: 1 } } };
};
const noLocks = { password: false, passkeys: false };

describe("stored settings", () => {
  test("none saved, or a damaged value, is the defaults: today's behaviour", () => {
    expect(parseStored(null)).toEqual(defaultAuthSettings());
    const quiet = console.warn; console.warn = () => {};
    try { expect(parseStored("{not json")).toEqual(defaultAuthSettings()); } finally { console.warn = quiet; }
    expect(parseStored("[]")).toEqual(defaultAuthSettings());
    expect(defaultAuthSettings()).toMatchObject({ passwordScope: "everywhere", passkeys: true, requireTwoFactor: false, oidc: { enabled: false } });
  });

  test("each field is read on its own; a wrong type is its default", () => {
    const s = parseStored(JSON.stringify({ passwordScope: "nowhere", passkeys: false, requireTwoFactor: "yes", oidc: { enabled: true, issuer: ISSUER, label: "", verified: { issuer: 1 } } }));
    expect(s.passwordScope).toBe("everywhere");   // no way to turn the password off from here
    expect(s.passkeys).toBe(false);
    expect(s.requireTwoFactor).toBe(false);
    expect(s.oidc).toMatchObject({ enabled: true, issuer: ISSUER, clientId: "", label: DEFAULT_OIDC_LABEL, verified: null });
  });
});

describe("applyInput", () => {
  test("a blank secret keeps the old one; clearing removes it; a new one replaces it", () => {
    expect(applyInput(verifiedSettings(), input(), noLocks).oidc.clientSecret).toBe("old");
    expect(applyInput(verifiedSettings(), input({}, { clientSecret: "new" }), noLocks).oidc.clientSecret).toBe("new");
    expect(applyInput(verifiedSettings(), input({}, { clearClientSecret: true }), noLocks).oidc.clientSecret).toBe("");
  });

  test("the test result belongs to one issuer, client ID and secret", () => {
    expect(applyInput(verifiedSettings(), input({}, { issuer: ` ${ISSUER} ` }), noLocks).oidc.verified).not.toBeNull();
    expect(applyInput(verifiedSettings(), input({}, { issuer: `${ISSUER}/` }), noLocks).oidc.verified).toBeNull();
    expect(applyInput(verifiedSettings(), input({}, { clientId: "other" }), noLocks).oidc.verified).toBeNull();
    // A blank secret keeps the stored one, and the test with it; a new or removed one does not.
    expect(oidcVerified(applyInput(verifiedSettings(), input({}, { clientSecret: "" }), noLocks).oidc)).toBe(true);
    expect(applyInput(verifiedSettings(), input({}, { clientSecret: "old" }), noLocks).oidc.verified).not.toBeNull();
    expect(applyInput(verifiedSettings(), input({}, { clientSecret: "new" }), noLocks).oidc.verified).toBeNull();
    expect(applyInput(verifiedSettings(), input({}, { clearClientSecret: true }), noLocks).oidc.verified).toBeNull();
    // And a stored test made with another secret is no test of this one.
    expect(oidcVerified({ ...verifiedSettings().oidc, clientSecret: "changed behind it" })).toBe(false);
    // Nor is one stored before the secret was part of it.
    const legacy = JSON.stringify({ oidc: { issuer: ISSUER, clientId: "anpan", verified: { issuer: ISSUER, clientId: "anpan", at: 1 } } });
    expect(parseStored(legacy).oidc.verified).toBeNull();
  });

  test("what config.toml locks keeps its saved value", () => {
    const current = { ...defaultAuthSettings(), passkeys: true };
    const next = applyInput(current, input({ passkeys: false, passwordScope: "local" }), { password: true, passkeys: true });
    expect(next.passkeys).toBe(true);
    expect(next.passwordScope).toBe("everywhere");
  });

  test("a blank label is the default", () => {
    expect(applyInput(defaultAuthSettings(), input({}, { label: "  " }), noLocks).oidc.label).toBe(DEFAULT_OIDC_LABEL);
  });
});

describe("settingsProblem", () => {
  const check = (next: StoredAuthSettings, c: GuardContext = ctx(), current = verifiedSettings()) => settingsProblem(current, next, c);

  test("the issuer must be https, or http on this machine's loopback", () => {
    expect(issuerProblem("https://id.example.com")).toBeNull();
    expect(issuerProblem("http://127.0.0.1:1411")).toBeNull();
    expect(issuerProblem("http://localhost:1411")).toBeNull();
    expect(issuerProblem("http://id.example.com")).toContain("https");
    expect(issuerProblem("http://192.168.1.5")).toContain("https");
    expect(issuerProblem("https://id.example.com/?x=1")).toContain("query");
    expect(issuerProblem("id.example.com")).toContain("full URL");
    expect(check(applyInput(verifiedSettings(), input({}, { issuer: "http://id.example.com" }), noLocks))).toContain("https");
  });

  test("sign-in with the provider can be turned on only once tested", () => {
    const fresh = defaultAuthSettings();
    expect(check(applyInput(fresh, input({}, { enabled: true }), noLocks), ctx(), fresh)).toContain("Test");
    expect(check(applyInput(verifiedSettings(), input({}, { enabled: true }), noLocks))).toBeNull();
    const on = applyInput(verifiedSettings(), input({}, { enabled: true }), noLocks);
    expect(check(applyInput(on, input({}, { enabled: true, clientId: "x" }), noLocks), ctx(), on)).toContain("Changing the issuer");
    expect(check(applyInput(fresh, input({}, { enabled: true, issuer: "" }), noLocks), ctx(), fresh)).toContain("issuer URL and client ID");
  });

  test("two-factor can be required only by someone who has it on", () => {
    const next = applyInput(verifiedSettings(), input({ requireTwoFactor: true }), noLocks);
    expect(check(next)).toContain("two-factor");
    expect(check(next, ctx({ hasTotp: true }))).toBeNull();
    // Already required: other changes are not held up by it.
    expect(check(next, ctx(), next)).toBeNull();
  });

  test("the lockout guard: from a public address, something must still work there", () => {
    const localOnly = applyInput(verifiedSettings(), input({ passwordScope: "local" }), noLocks);
    expect(check(localOnly)).toContain("no way to sign in from this address");
    // A passkey for this address will do; one for another address will not.
    expect(check(localOnly, ctx({ passkeyHosts: ["anpan.example.com"] }))).toBeNull();
    expect(check(localOnly, ctx({ passkeyHosts: ["192.168.1.5"] }))).toContain("no way");
    // Nor will passkeys turned off, here or by config.toml.
    const noPasskeys = applyInput(verifiedSettings(), input({ passwordScope: "local", passkeys: false }), noLocks);
    expect(check(noPasskeys, ctx({ passkeyHosts: ["anpan.example.com"] }))).toContain("no way");
    expect(check(localOnly, ctx({ passkeyHosts: ["anpan.example.com"], locks: { password: false, passkeys: true } }))).toContain("no way");
    // A tested provider with a linked identity will.
    const withOidc = applyInput(verifiedSettings(), input({ passwordScope: "local", passkeys: false }, { enabled: true }), noLocks);
    expect(check(withOidc, ctx({ oidcLinksAt: i => (i === ISSUER ? 1 : 0) }))).toBeNull();
    expect(check(withOidc)).toContain("no way");                    // tested, but nothing linked
    // On the local network the password always works.
    expect(check(noPasskeys, ctx({ local: true, hostname: "192.168.1.5" }))).toBeNull();
  });

  test("with the password locked off by config.toml, the guard holds locally too", () => {
    const next = applyInput(verifiedSettings(), input({ passkeys: false }), noLocks);
    expect(check(next, ctx({ local: true, locks: { password: true, passkeys: false } }))).toContain("no way");
  });

  test("waysIn names what works from here", () => {
    const s = verifiedSettings();
    expect(waysIn(s, ctx())).toEqual(["password"]);
    expect(waysIn({ ...s, passwordScope: "local" }, ctx({ passkeyHosts: ["anpan.example.com"] }))).toEqual(["passkey"]);
    expect(waysIn({ ...s, passwordScope: "local" }, ctx({ hostname: null, passkeyHosts: ["anpan.example.com"] }))).toEqual([]);
  });
});

// ─── Through the app, on a real socket ───────────────────────────────────────

const app = createApp(TEST_JWT);
const username = `settings-${crypto.randomUUID().slice(0, 8)}`;
const password = "settings-password-1";
let base: string;
let lanHost: string;
let userId: number;
let cookie: string;

/**
 * A request over the socket, from 127.0.0.1. `host` picks how it is addressed: the IP (the
 * local network) by default, or a public name as through the reverse proxy.
 */
const call = (method: string, path: string, opts: { body?: unknown; host?: string; headers?: Record<string, string>; cookie?: string | null } = {}) => {
  const host = opts.host ?? lanHost;
  return fetch(`${base}${path}`, {
    method,
    headers: {
      host,
      ...(method !== "GET" && { origin: `http://${host}` }),
      ...(opts.body !== undefined && { "content-type": "application/json" }),
      ...(opts.cookie !== null && { cookie: opts.cookie ?? cookie }),
      ...opts.headers,
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
};
const json = async (res: Response) => (await res.json()) as Record<string, unknown>;
const PUBLIC = "anpan.example.com";
const body = (over: Partial<AuthSettingsInput> = {}, oidc: Partial<AuthSettingsInput["oidc"]> = {}) =>
  ({ ...input(over, { issuer: "", clientId: "", ...oidc }) });
const login = (host?: string, headers?: Record<string, string>) =>
  call("POST", "/api/auth/login", { body: { username, password }, host, headers, cookie: null });

beforeAll(async () => {
  app.listen({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${app.server!.port}`;
  lanHost = `127.0.0.1:${app.server!.port}`;
  userId = (await UserStore.create(username, password)).id;
  const res = await login();
  cookie = /anpan_session=[^;]+/.exec(res.headers.get("set-cookie") ?? "")![0];
});
afterAll(async () => {
  await app.stop(true);
  AuthSettings.reset();
  TwoFactorStore.disable(userId);
  await db.delete(passkeys).where(eq(passkeys.userId, userId));
  await db.delete(oidcLinks).where(eq(oidcLinks.userId, userId));
  await db.delete(users).where(eq(users.id, userId));
});
beforeEach(() => AuthSettings.reset());

describe("GET/PUT /api/settings/auth", () => {
  test("a signed-in browser only", async () => {
    expect((await call("GET", "/api/settings/auth", { cookie: null })).status).toBe(401);
    expect((await call("GET", "/api/settings/auth", { headers: { authorization: "Bearer anpan_0123456789ab_x" } })).status).toBe(403);
    expect((await call("PUT", "/api/settings/auth", { body: body(), headers: { origin: "https://evil.example" } })).status).toBe(403);
  });

  test("an install that never saved any shows today's behaviour", async () => {
    const view = await json(await call("GET", "/api/settings/auth"));
    expect(view).toMatchObject({
      settings: { passwordScope: "everywhere", passkeys: true, requireTwoFactor: false, oidc: { enabled: false, hasClientSecret: false, label: DEFAULT_OIDC_LABEL } },
      locks: { password: false, passkeys: false },
      oidcStatus: { configured: false, verified: false, usable: false },
      here: { local: true, waysIn: ["password"] },
    });
    expect(await json(await call("GET", "/api/auth/methods"))).toEqual({ form: true, formLocalOnly: false, passkey: true, oidc: null });
  });

  test("a save from an old session asks for the password", async () => {
    await db.update(sessions).set({ createdAt: new Date(Date.now() - 60 * 60_000) }).where(eq(sessions.userId, userId));
    const asked = await call("PUT", "/api/settings/auth", { body: body({ passkeys: false }) });
    expect(asked.status).toBe(403);
    expect(await json(asked)).toMatchObject({ passwordRequired: true });
    expect((await call("PUT", "/api/settings/auth", { body: { ...body({ passkeys: false }), password: "wrong-password" } })).status).toBe(403);
    const saved = await call("PUT", "/api/settings/auth", { body: { ...body({ passkeys: false }), password } });
    expect(saved.status).toBe(200);
    expect(await json(saved)).toMatchObject({ settings: { passkeys: false } });
    await db.update(sessions).set({ createdAt: new Date() }).where(eq(sessions.userId, userId));
  });
});

describe("password only on the local network", () => {
  test("saved from the LAN; then refused through the proxy, accepted on the LAN", async () => {
    expect((await call("PUT", "/api/settings/auth", { body: body({ passwordScope: "local" }) })).status).toBe(200);

    expect((await login()).status).toBe(200);
    const viaProxy = await login(PUBLIC, { "x-forwarded-for": "198.51.100.7" });
    expect(viaProxy.status).toBe(403);
    expect(String((await json(viaProxy)).error)).toContain("local network");
    // The proxy headers alone refuse it, whatever Host says.
    expect((await login(lanHost, { "x-forwarded-for": "192.168.1.31" })).status).toBe(403);
    expect((await login(lanHost, { "x-real-ip": "192.168.1.31" })).status).toBe(403);
    // A public name without proxy headers is still not the LAN.
    expect((await login(PUBLIC)).status).toBe(403);
    // Setup too, as after --reset-user: and the refusal says where it can be finished.
    const setup = await call("POST", "/api/auth/setup", { body: { username: "someone", password }, host: PUBLIC, cookie: null });
    expect(setup.status).toBe(403);
    expect(String((await json(setup)).error)).toContain("Open anpan-os by its IP address");

    expect(await json(await call("GET", "/api/auth/methods", { host: PUBLIC }))).toMatchObject({ form: false, formLocalOnly: true });
    expect(await json(await call("GET", "/api/auth/methods"))).toMatchObject({ form: true, formLocalOnly: false });
  });

  test("refused from a public address when nothing else would work there", async () => {
    const res = await call("PUT", "/api/settings/auth", { body: body({ passwordScope: "local" }), host: PUBLIC });
    expect(res.status).toBe(422);
    expect(String((await json(res)).error)).toContain("no way to sign in from this address");
    // With a passkey for that address it goes through.
    await db.insert(passkeys).values({ userId, credentialId: `cred-${username}`, publicKey: "x", counter: 0, rpId: PUBLIC });
    try {
      const ok = await call("PUT", "/api/settings/auth", { body: body({ passwordScope: "local" }), host: PUBLIC });
      expect(ok.status).toBe(200);
      expect(await json(ok)).toMatchObject({ here: { local: false, passkey: true, waysIn: ["passkey"] } });
      // And that passkey cannot now be removed from there: it is the last way in.
      const [pk] = await db.select().from(passkeys).where(eq(passkeys.userId, userId));
      const del = await call("DELETE", `/api/auth/passkey/credentials/${pk!.id}`, { host: PUBLIC });
      expect(del.status).toBe(409);
      expect(String((await json(del)).error)).toContain("local network");
      // From the LAN, where the password works, it can.
      expect((await call("DELETE", `/api/auth/passkey/credentials/${pk!.id}`)).status).toBe(200);
    } finally {
      await db.delete(passkeys).where(eq(passkeys.userId, userId));
    }
  });

  test("a passkey at an origin passkey_allowed_origins leaves out is no way in there", async () => {
    await db.insert(passkeys).values({ userId, credentialId: `origin-${username}`, publicKey: "x", counter: 0, rpId: PUBLIC });
    try {
      Object.defineProperty(config, "passkeyAllowedOrigins", { value: ["https://elsewhere.example"], configurable: true });
      try {
        // The login route would refuse that passkey here, so it cannot be what keeps a way in.
        const res = await call("PUT", "/api/settings/auth", { body: body({ passwordScope: "local" }), host: PUBLIC });
        expect(res.status).toBe(422);
        expect(String((await json(res)).error)).toContain("no way to sign in from this address");
        // Listed, it counts again. (It must also be an allowed origin for the cross-site check.)
        Object.defineProperty(config, "passkeyAllowedOrigins", { value: [`http://${PUBLIC}`], configurable: true });
        expect((await call("PUT", "/api/settings/auth", { body: body({ passwordScope: "local" }), host: PUBLIC })).status).toBe(200);
      } finally {
        Reflect.deleteProperty(config, "passkeyAllowedOrigins");
      }
    } finally {
      await db.delete(passkeys).where(eq(passkeys.userId, userId));
    }
  });

  test("the page's view, a GET with no Origin, still sees the passkey for its address", async () => {
    AuthSettings.save({ ...defaultAuthSettings(), passwordScope: "local" });
    await db.insert(passkeys).values({ userId, credentialId: `view-${username}`, publicKey: "x", counter: 0, rpId: PUBLIC });
    try {
      const view = await json(await call("GET", "/api/settings/auth", { host: PUBLIC }));
      expect(view).toMatchObject({ here: { local: false, passkey: true, waysIn: ["passkey"] } });
      // At another address that passkey does not work, and the view says so.
      const elsewhere = await json(await call("GET", "/api/settings/auth", { host: "other.example.com" }));
      expect(elsewhere).toMatchObject({ here: { passkey: false, waysIn: [] } });
    } finally {
      await db.delete(passkeys).where(eq(passkeys.userId, userId));
    }
  });
});

describe("passkeys and config.toml's lock", () => {
  test("passkeys turned off here are off for sign-in and registration", async () => {
    expect((await call("PUT", "/api/settings/auth", { body: body({ passkeys: false }) })).status).toBe(200);
    expect(await json(await call("GET", "/api/auth/methods"))).toMatchObject({ passkey: false });
    expect((await call("POST", "/api/auth/passkey/login-options", { body: {}, cookie: null })).status).toBe(403);
    expect((await call("POST", "/api/auth/passkey/register-options", { body: {} })).status).toBe(403);
  });

  test("a method config.toml turns off is shown locked, and a save cannot turn it on", async () => {
    Object.defineProperty(config, "disabledLoginMethods", { value: new Set(["passkey"]), configurable: true });
    try {
      const view = await json(await call("GET", "/api/settings/auth"));
      expect(view.locks).toEqual({ password: false, passkeys: true });
      expect((await call("PUT", "/api/settings/auth", { body: body({ passkeys: true }) })).status).toBe(200);
      expect(await json(await call("GET", "/api/auth/methods"))).toMatchObject({ passkey: false });
      expect((await call("POST", "/api/auth/passkey/login-options", { body: {}, cookie: null })).status).toBe(403);
    } finally {
      Reflect.deleteProperty(config, "disabledLoginMethods");
    }
  });

  test("with the password locked off, it stays off on the LAN too", async () => {
    Object.defineProperty(config, "disabledLoginMethods", { value: new Set(["form"]), configurable: true });
    try {
      expect(await json(await call("GET", "/api/auth/methods"))).toMatchObject({ form: false, formLocalOnly: false });
      expect((await login()).status).toBe(403);
    } finally {
      Reflect.deleteProperty(config, "disabledLoginMethods");
    }
  });
});

describe("requiring two-factor sign-in", () => {
  const code = (secret: string) => hotp(base32Decode(secret), stepAt(Date.now()));

  test("only with it on; then it cannot be turned off until no longer required", async () => {
    const refused = await call("PUT", "/api/settings/auth", { body: body({ requireTwoFactor: true }) });
    expect(refused.status).toBe(422);
    expect(String((await json(refused)).error)).toContain("Account → Security");

    const secret = newTotpSecret();
    TwoFactorStore.enable(userId, secret, stepAt(Date.now()) - 2, newRecoveryCodes());
    expect((await call("PUT", "/api/settings/auth", { body: body({ requireTwoFactor: true }) })).status).toBe(200);

    // Required: a right password still gives a ticket for the code, never a session.
    const first = await json(await login());
    expect(first).toMatchObject({ twoFactor: true });

    const off = await call("POST", "/api/auth/2fa/disable", { body: { code: code(secret) } });
    expect(off.status).toBe(409);
    expect(String((await json(off)).error)).toContain("Server settings");
    expect(await TwoFactorStore.isEnabled(userId)).toBe(true);

    expect((await call("PUT", "/api/settings/auth", { body: body({ requireTwoFactor: false }) })).status).toBe(200);
    expect((await call("POST", "/api/auth/2fa/disable", { body: { code: code(secret) } })).status).toBe(200);
  });
});

describe("changes made at the same moment", () => {
  const code = (secret: string) => hotp(base32Decode(secret), stepAt(Date.now()));

  /**
   * Make the next call of a store read wait, once it has read, until released: a request
   * paused between its check and its write, for another to run in the gap.
   */
  function holdNextRead<A extends unknown[], R>(obj: object, name: string, real: (...args: A) => Promise<R>) {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    let reached!: () => void;
    const paused = new Promise<void>(r => { reached = r; });
    const spy = spyOn(obj as Record<string, (...args: A) => Promise<R>>, name).mockImplementationOnce(async (...args: A) => {
      const value = await real(...args);
      reached();
      await gate;
      return value;
    });
    return { paused, release, restore: () => spy.mockRestore() };
  }

  test("a save whose session is signed out while it is checked saves nothing", async () => {
    const own = /anpan_session=[^;]+/.exec((await login()).headers.get("set-cookie") ?? "")![0];
    // The guard's read is the last await before the save: the sign-out lands in it.
    const spy = spyOn(TwoFactorStore, "isEnabled").mockImplementationOnce(async () => {
      expect((await call("POST", "/api/auth/logout", { body: {}, cookie: own })).status).toBe(200);
      return false;
    });
    try {
      const res = await call("PUT", "/api/settings/auth", { body: body({ passkeys: false }), cookie: own });
      expect(res.status).toBe(401);
      expect(AuthSettings.get().passkeys).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  test("requiring two-factor while it is being turned off: the turning off is refused", async () => {
    const secret = newTotpSecret();
    TwoFactorStore.enable(userId, secret, stepAt(Date.now()) - 2, newRecoveryCodes());
    const held = holdNextRead(TwoFactorStore, "isEnabled", TwoFactorStore.isEnabled.bind(TwoFactorStore));
    try {
      // The save has seen two-factor on, and waits before saving the requirement.
      const save = call("PUT", "/api/settings/auth", { body: body({ requireTwoFactor: true }) });
      await held.paused;
      const off = call("POST", "/api/auth/2fa/disable", { body: { code: code(secret) } });
      await Bun.sleep(50);   // time to finish, if nothing made it wait
      held.release();
      const [saved, turnedOff] = await Promise.all([save, off]);
      expect(saved.status).toBe(200);
      expect(turnedOff.status).toBe(409);
      expect(AuthSettings.get().requireTwoFactor).toBe(true);
      expect(await TwoFactorStore.isEnabled(userId)).toBe(true);
    } finally {
      held.restore();
      TwoFactorStore.disable(userId);
    }
  });

  test("removing the last passkey and the last linked identity at once: one is refused", async () => {
    const issuer = "https://id.example.com";
    const s = defaultAuthSettings();
    AuthSettings.save({
      ...s,
      passwordScope: "local",
      oidc: { ...s.oidc, enabled: true, issuer, clientId: "c", verified: { issuer, clientId: "c", secret: secretFingerprint(""), at: Date.now() } },
    });
    const [pk] = await db.insert(passkeys).values({ userId, credentialId: `race-${username}`, publicKey: "x", counter: 0, rpId: PUBLIC }).returning();
    const [link] = await db.insert(oidcLinks).values({ userId, issuer, subject: `race-${username}` }).returning();
    const held = holdNextRead(PasskeyStore, "findByUserId", PasskeyStore.findByUserId.bind(PasskeyStore));
    try {
      // From a public address, where only the passkey and the identity work. The unlink has
      // counted the passkey, and waits before unlinking.
      const unlink = call("DELETE", `/api/auth/oidc/links/${link!.id}`, { host: PUBLIC });
      await held.paused;
      const remove = call("DELETE", `/api/auth/passkey/credentials/${pk!.id}`, { host: PUBLIC });
      await Bun.sleep(50);
      held.release();
      const [unlinked, removed] = await Promise.all([unlink, remove]);
      expect(unlinked.status).toBe(200);
      expect(removed.status).toBe(409);
      expect(await db.select().from(passkeys).where(eq(passkeys.userId, userId))).toHaveLength(1);
    } finally {
      held.restore();
      await db.delete(passkeys).where(eq(passkeys.userId, userId));
      await db.delete(oidcLinks).where(eq(oidcLinks.userId, userId));
    }
  });
});

describe("the settings pages' preview of the sign-in options", () => {
  // Worked out in the browser from GET /api/settings/auth; it must say what GET
  // /api/auth/methods says for the same settings, from the same place.
  test("agrees with the sign-in page for every combination of settings, locks and place", async () => {
    const issuer = "https://id.example.com";
    const tested = { issuer, clientId: "c", secret: secretFingerprint(""), at: Date.now() };
    const lockSets = [[], ["form"], ["passkey"], ["form", "passkey"]];
    let checked = 0;
    try {
      for (const locked of lockSets) {
        Object.defineProperty(config, "disabledLoginMethods", { value: new Set(locked), configurable: true });
        for (const passwordScope of ["everywhere", "local"] as const) {
          for (const passkeysOn of [true, false]) {
            for (const [enabled, verified] of [[false, false], [true, false], [false, true], [true, true]] as const) {
              const s = defaultAuthSettings();
              AuthSettings.save({
                ...s,
                passwordScope,
                passkeys: passkeysOn,
                oidc: { ...s.oidc, enabled, issuer, clientId: "c", label: "Pocket ID", verified: verified ? tested : null },
              });
              for (const host of [undefined, PUBLIC]) {
                const view = await json(await call("GET", "/api/settings/auth", { host })) as unknown as AuthSettingsView;
                const methods = await json(await call("GET", "/api/auth/methods", { host }));
                const preview = signInOptionsFor(savedSignInChoices(view), { local: view.here.local, locks: view.locks });
                expect(preview).toEqual(methods as unknown as typeof preview);
                checked++;
              }
            }
          }
        }
      }
    } finally {
      Reflect.deleteProperty(config, "disabledLoginMethods");
    }
    expect(checked).toBe(4 * 2 * 2 * 4 * 2);
  });
});
