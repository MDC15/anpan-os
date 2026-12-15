import { test, expect, describe, beforeAll, afterAll, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { createApp } from "../src/app";
import { db } from "../src/db/index";
import { oidcLinks, users } from "../src/db/schema";
import { AuthSettings, defaultAuthSettings, secretFingerprint } from "../src/lib/auth-settings";
import { OidcFlows } from "../src/lib/oidc-flows";
import { endpointUsable, oidcClient, pkceChallenge } from "../src/lib/oidc";
import { SessionStore } from "../src/stores/session-store";
import { TwoFactorStore } from "../src/stores/two-factor-store";
import { UserStore } from "../src/stores/user-store";
import { newRecoveryCodes, newTotpSecret, stepAt } from "../src/lib/totp";
import { FakeOidcProvider } from "./fake-oidc";
import { TEST_JWT, extractCookie } from "./helpers";

/**
 * Sign-in with an OpenID Connect provider, end to end against a fake provider: testing the
 * settings, linking an identity, signing in with it, and every way a callback is refused.
 */

const app = createApp(TEST_JWT);
const provider = new FakeOidcProvider();
const username = `oidc-${crypto.randomUUID().slice(0, 8)}`;
const password = "oidc-password-1";
const ORIGIN = "http://localhost";
let userId: number;
let session: string;

const call = (method: string, path: string, opts: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) =>
  app.handle(new Request(`${ORIGIN}${path}`, {
    method,
    headers: {
      ...(opts.body !== undefined && { "content-type": "application/json" }),
      ...(method !== "GET" && { origin: ORIGIN, host: "localhost" }),
      ...(opts.cookie && { cookie: opts.cookie }),
      ...opts.headers,
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  }));
/** A valid body for PUT /api/settings/auth: the defaults. */
const SETTINGS_BODY = { passwordScope: "everywhere", passkeys: true, requireTwoFactor: false, oidc: { enabled: false, issuer: "", clientId: "", label: "" } };
const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

/** The `name=value` of a cookie a response sets, or null. */
function setCookie(res: Response, name: string): { pair: string; attrs: string } | null {
  for (const raw of res.headers.getSetCookie()) {
    const [pair, ...rest] = raw.split(";");
    if (pair!.startsWith(`${name}=`)) return { pair: pair!.trim(), attrs: rest.join(";") };
  }
  return null;
}

/** Start a flow, follow the provider's automatic sign-in, and return the callback request. */
async function begin(path: string, cookie?: string, body: unknown = {}) {
  const res = await call("POST", path, { body, cookie });
  if (res.status !== 200) return { res, callbackUrl: null, binding: null };
  const { url } = (await res.json()) as { url: string };
  const binding = setCookie(res, "anpan_oidc")!;
  const atProvider = await fetch(url, { redirect: "manual" });
  return { res, url, callbackUrl: atProvider.headers.get("location")!, binding };
}

/** Deliver the callback as the browser would: no Origin, only the flow cookie (it is Lax). */
const callback = (url: string, cookie?: string | null) =>
  app.handle(new Request(url, { headers: cookie ? { cookie } : {} }));

/** A whole flow, start to callback. */
async function flow(path: string, cookie?: string, body: unknown = {}) {
  const started = await begin(path, cookie, body);
  if (!started.callbackUrl) throw new Error(`could not start ${path}: ${started.res.status} ${await started.res.text()}`);
  const res = await callback(started.callbackUrl, started.binding!.pair);
  return { res, html: await res.text(), started };
}

function configure(extra: Partial<ReturnType<typeof defaultAuthSettings>["oidc"]> = {}) {
  const s = defaultAuthSettings();
  AuthSettings.save({ ...s, oidc: { ...s.oidc, issuer: provider.issuer, clientId: provider.clientId, clientSecret: provider.clientSecret, ...extra } });
  oidcClient.forget();
}

/** Settings already proven and turned on, as after a test and a save. */
function configureUsable() {
  configure({ enabled: true, verified: { issuer: provider.issuer, clientId: provider.clientId, secret: secretFingerprint(provider.clientSecret), at: Date.now() } });
}

async function signIn(): Promise<string> {
  const res = await call("POST", "/api/auth/login", { body: { username, password } });
  return extractCookie(res).cookie;
}

beforeAll(async () => {
  await provider.start();
  userId = (await UserStore.create(username, password)).id;
  session = await signIn();
});
afterAll(async () => {
  try {
    // Leave the shared sign-in limiter as found: the failures above count against the
    // in-process address every test file signs in from, and a right sign-in clears them.
    provider.reset();
    await db.delete(oidcLinks).where(eq(oidcLinks.userId, userId));
    configure();
    await flow("/api/auth/oidc/link", session);
    configureUsable();
    expect((await flow("/api/auth/oidc/login")).res.status).toBe(200);
  } finally {
    // Whatever happened above: no fake provider or saved settings left for the next file.
    provider.stop();
    AuthSettings.reset();
    oidcClient.forget();
    TwoFactorStore.disable(userId);
    await db.delete(oidcLinks).where(eq(oidcLinks.userId, userId));
    await db.delete(users).where(eq(users.id, userId));
  }
});
beforeEach(async () => {
  provider.reset();
  await db.delete(oidcLinks).where(eq(oidcLinks.userId, userId));
  configure();
});

describe("testing the settings", () => {
  test("a round trip marks them tested, and only then can sign-in with it be turned on", async () => {
    const body = { passwordScope: "everywhere", passkeys: true, requireTwoFactor: false, oidc: { enabled: true, issuer: provider.issuer, clientId: provider.clientId, label: "Sign in with Pocket ID" } };
    const early = await call("PUT", "/api/settings/auth", { body, cookie: session });
    expect(early.status).toBe(422);
    expect(String((await json(early)).error)).toContain("Test");

    const { res, html, started } = await flow("/api/auth/oidc/test", session);
    expect(res.status).toBe(200);
    expect(html).toContain('http-equiv="refresh"');
    expect(html).toContain("/settings/authentication?oidc=tested");
    expect(html).toContain("ana@example.com");

    // The authorization request: code + PKCE S256 + state + nonce, the scopes, and the
    // callback on the origin the page is on.
    const q = new URL(started.url!).searchParams;
    expect(q.get("response_type")).toBe("code");
    expect(q.get("scope")).toBe("openid profile email");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/oidc/callback`);
    expect(q.get("state")!.length).toBeGreaterThan(30);
    expect(q.get("nonce")!.length).toBeGreaterThan(30);
    // The secret went in the Basic header, which the provider says it takes.
    expect(provider.lastClientAuth).toBe("basic");

    const after = await json(await call("GET", "/api/settings/auth", { cookie: session }));
    expect(after.oidcStatus).toMatchObject({ configured: true, verified: true, usable: false, linked: 0 });
    // Never the secret itself.
    expect(JSON.stringify(after)).not.toContain(provider.clientSecret);
    expect(after.settings).toMatchObject({ oidc: { hasClientSecret: true } });

    const on = await call("PUT", "/api/settings/auth", { body, cookie: session });
    expect(on.status).toBe(200);
    expect(await json(on)).toMatchObject({ oidcStatus: { usable: true } });
    expect(await json(await call("GET", "/api/auth/methods"))).toMatchObject({ oidc: { label: "Sign in with Pocket ID" } });
  });

  test("a different issuer or client ID is not tested by the old test", async () => {
    configureUsable();
    const body = { passwordScope: "everywhere", passkeys: true, requireTwoFactor: false, oidc: { enabled: false, issuer: provider.issuer, clientId: "another-client", label: "" } };
    expect((await call("PUT", "/api/settings/auth", { body, cookie: session })).status).toBe(200);
    const after = await json(await call("GET", "/api/settings/auth", { cookie: session }));
    expect(after.oidcStatus).toMatchObject({ verified: false, usable: false });
    // A blank label is the default, and a blank secret kept the old one.
    expect(after.settings).toMatchObject({ oidc: { label: "Sign in with OpenID Connect", hasClientSecret: true } });
  });

  test("a new client secret, or none, is not tested by the old test", async () => {
    for (const secret of [{ clientSecret: "a-new-secret" }, { clearClientSecret: true }]) {
      configureUsable();
      AuthSettings.save({ ...AuthSettings.get(), oidc: { ...AuthSettings.get().oidc, enabled: false } });
      const body = { passwordScope: "everywhere", passkeys: true, requireTwoFactor: false, oidc: { enabled: false, issuer: provider.issuer, clientId: provider.clientId, label: "", ...secret } };
      expect((await call("PUT", "/api/settings/auth", { body, cookie: session })).status).toBe(200);
      const after = await json(await call("GET", "/api/settings/auth", { cookie: session }));
      expect(after.oidcStatus).toMatchObject({ verified: false, usable: false });
    }
  });

  test("a test that comes back after the settings changed proves nothing", async () => {
    const started = await begin("/api/auth/oidc/test", session);
    configure({ clientId: "changed-meanwhile" });
    const res = await callback(started.callbackUrl!, started.binding!.pair);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("changed meanwhile");
    expect(AuthSettings.get().oidc.verified).toBeNull();
  });

  test("a provider that names itself differently is refused before leaving", async () => {
    provider.tamper.discoveryIssuer = `${provider.issuer}/`;
    const res = await call("POST", "/api/auth/oidc/test", { body: {}, cookie: session });
    expect(res.status).toBe(502);
    expect(String((await json(res)).error)).toContain("calls itself");
  });

  test("an authorization endpoint with a query of its own works, and keeps the query", async () => {
    provider.tamper.authorizeQuery = "tenant=home";
    const { res } = await flow("/api/auth/oidc/test", session);
    expect(res.status).toBe(200);
    const q = provider.authorizeRequests.at(-1)!;
    expect(q.get("tenant")).toBe("home");
    expect(q.get("response_type")).toBe("code");
  });

  test("a token the provider will not give, or one that does not verify, fails the test", async () => {
    const cases: [Partial<typeof provider.tamper>, string][] = [
      [{ tokenError: "invalid_client" }, "refused"],
      [{ foreignKey: true }, "did not verify"],
      [{ audience: "someone-else" }, "aud"],
      [{ issuer: "https://evil.example" }, "iss"],
      [{ expiresIn: -600 }, "expired"],
      [{ nonce: "replayed" }, "nonce"],
    ];
    for (const [tamper, expected] of cases) {
      provider.tamper = tamper;
      const { res, html } = await flow("/api/auth/oidc/test", session);
      expect(res.status).toBe(400);
      expect(html).toContain(expected);
    }
    expect(AuthSettings.get().oidc.verified).toBeNull();
  });

  test("a public client sends no secret, only PKCE", async () => {
    configure({ clientSecret: "" });
    await flow("/api/auth/oidc/test", session);
    expect(provider.lastClientAuth).toBe("none");   // and the fake, wanting a secret, refused
  });
});

describe("linking and signing in", () => {
  test("an identity that is not linked is refused, and gets no session", async () => {
    configureUsable();
    const { res, html } = await flow("/api/auth/oidc/login");
    expect(res.status).toBe(400);
    expect(html).toContain("not linked");
    expect(html).toContain("ana@example.com");
    expect(setCookie(res, "anpan_session")).toBeNull();
  });

  test("link once from Account, then that identity signs in — and only that one", async () => {
    const linked = await flow("/api/auth/oidc/link", session);
    expect(linked.res.status).toBe(200);
    expect(linked.html).toContain("/account/security?oidc=linked");
    // Linking proves the settings as a test does.
    expect(AuthSettings.get().oidc.verified).not.toBeNull();
    const listed = await json(await call("GET", "/api/auth/oidc/links", { cookie: session }));
    expect(listed).toMatchObject({ configured: true, usable: false, label: "Sign in with OpenID Connect" });
    const links = listed.links as { id: number; label: string; current: boolean; lastUsedAt: string | null }[];
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ label: "ana@example.com", current: true, lastUsedAt: null });

    configureUsable();
    const { res, html } = await flow("/api/auth/oidc/login");
    expect(res.status).toBe(200);
    const cookie = setCookie(res, "anpan_session");
    expect(cookie).not.toBeNull();
    const status = await json(await call("GET", "/api/auth/status", { cookie: cookie!.pair }));
    expect(status).toMatchObject({ authenticated: true, username });
    expect(html).toContain('content="0;url=/"');

    // Someone else at the same provider, with the same email even, is not let in.
    provider.user = { sub: "pocket-user-2", email: "ana@example.com", username: "ana" };
    const other = await flow("/api/auth/oidc/login");
    expect(other.res.status).toBe(400);
    expect(other.html).toContain("not linked");
    const touched = (await json(await call("GET", "/api/auth/oidc/links", { cookie: session }))).links as { lastUsedAt: string | null }[];
    expect(touched[0]!.lastUsedAt).not.toBeNull();
  });

  test("signing in with it does not ask for the authenticator app", async () => {
    TwoFactorStore.enable(userId, newTotpSecret(), stepAt(Date.now()) - 2, newRecoveryCodes());
    try {
      await flow("/api/auth/oidc/link", session);
      configureUsable();
      const { res } = await flow("/api/auth/oidc/login");
      expect(setCookie(res, "anpan_session")).not.toBeNull();
    } finally {
      TwoFactorStore.disable(userId);
    }
  });

  test("the session is set by a page that moves on itself, not by a redirect (SameSite=Strict)", async () => {
    await flow("/api/auth/oidc/link", session);
    configureUsable();
    const { res, html } = await flow("/api/auth/oidc/login");
    // A 3xx from a cross-site navigation keeps the next load cross-site, and a Strict cookie
    // would not go with it. A 200 page whose own navigation is same-site does carry it.
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(setCookie(res, "anpan_session")!.attrs.toLowerCase()).toContain("samesite=strict");
    expect(html).toMatch(/<script nonce="[^"]+">location\.replace\("\/"\)<\/script>/);
    expect(res.headers.get("content-security-policy")).toContain("script-src 'nonce-");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("the flow cookie is Lax, scoped to these routes, and the callback clears it", async () => {
    configureUsable();
    const started = await begin("/api/auth/oidc/login");
    const attrs = started.binding!.attrs.toLowerCase();
    expect(attrs).toContain("samesite=lax");
    expect(attrs).toContain("httponly");
    expect(attrs).toContain("path=/api/auth/oidc");
    const res = await callback(started.callbackUrl!, started.binding!.pair);
    const cleared = setCookie(res, "anpan_oidc")!.attrs.toLowerCase();
    expect(cleared).toContain("max-age=0");
    expect(cleared).toContain("path=/api/auth/oidc");
  });

  test("a link needs the password once the session is not new, and a session to start", async () => {
    const fresh = await signIn();
    const { sessions } = await import("../src/db/schema");
    await db.update(sessions).set({ createdAt: new Date(Date.now() - 60 * 60_000) }).where(eq(sessions.userId, userId));
    const asked = await call("POST", "/api/auth/oidc/link", { body: {}, cookie: fresh });
    expect(asked.status).toBe(403);
    expect(await json(asked)).toMatchObject({ passwordRequired: true });
    const { res } = await flow("/api/auth/oidc/link", fresh, { password });
    expect(res.status).toBe(200);
    expect((await call("POST", "/api/auth/oidc/link", { body: {} })).status).toBe(401);
    session = await signIn();
  });

  test("a link whose session was signed out meanwhile does nothing", async () => {
    const own = await signIn();
    const started = await begin("/api/auth/oidc/link", own);
    expect((await call("POST", "/api/auth/logout", { cookie: own })).status).toBe(200);
    const res = await callback(started.callbackUrl!, started.binding!.pair);
    expect(await res.text()).toContain("signed out meanwhile");
    expect((await json(await call("GET", "/api/auth/oidc/links", { cookie: session }))).links).toEqual([]);
  });

  test("a link or test whose session signs out while the provider exchange waits does nothing", async () => {
    for (const path of ["/api/auth/oidc/link", "/api/auth/oidc/test"]) {
      const own = await signIn();
      provider.tamper.duringToken = async () => {
        expect((await call("POST", "/api/auth/logout", { cookie: own })).status).toBe(200);
      };
      const { html } = await flow(path, own);
      expect(html).toContain("signed out meanwhile");
      provider.tamper = {};
    }
    expect((await json(await call("GET", "/api/auth/oidc/links", { cookie: session }))).links).toEqual([]);
    expect(AuthSettings.get().oidc.verified).toBeNull();
  });

  test("a link or test whose client changes while the provider exchange waits does nothing", async () => {
    const changes = [
      () => configure({ clientId: "changed-meanwhile" }),
      // The same issuer and client ID with another secret: a test with the old one proves nothing.
      () => configure({ clientSecret: "changed-meanwhile" }),
    ];
    for (const change of changes) {
      for (const path of ["/api/auth/oidc/link", "/api/auth/oidc/test"]) {
        configure();
        provider.tamper.duringToken = change;
        const { html } = await flow(path, session);
        expect(html).toContain("changed meanwhile");
        provider.tamper = {};
      }
    }
    expect((await json(await call("GET", "/api/auth/oidc/links", { cookie: session }))).links).toEqual([]);
    expect(AuthSettings.get().oidc.verified).toBeNull();
  });

  test("unlinking: refused for someone else's, and then the identity no longer signs in", async () => {
    await flow("/api/auth/oidc/link", session);
    const [link] = (await json(await call("GET", "/api/auth/oidc/links", { cookie: session }))).links as { id: number }[];
    expect((await call("DELETE", `/api/auth/oidc/links/${link!.id + 1000}`, { cookie: session })).status).toBe(404);
    expect((await call("DELETE", `/api/auth/oidc/links/${link!.id}`, { cookie: session })).status).toBe(200);
    configureUsable();
    expect((await flow("/api/auth/oidc/login")).html).toContain("not linked");
  });

  test("the last way in from here cannot be unlinked", async () => {
    await flow("/api/auth/oidc/link", session);
    const [link] = (await json(await call("GET", "/api/auth/oidc/links", { cookie: session }))).links as { id: number }[];
    configureUsable();
    // Password local-only, and this in-process request is not from the local network.
    AuthSettings.save({ ...AuthSettings.get(), passwordScope: "local" });
    try {
      const res = await call("DELETE", `/api/auth/oidc/links/${link!.id}`, { cookie: session });
      expect(res.status).toBe(409);
      expect(String((await json(res)).error)).toContain("only way");
    } finally {
      AuthSettings.save({ ...AuthSettings.get(), passwordScope: "everywhere" });
    }
    expect((await call("DELETE", `/api/auth/oidc/links/${link!.id}`, { cookie: session })).status).toBe(200);
  });

  test("failed sign-ins count against the sign-in limiter, and a good one clears it", async () => {
    await flow("/api/auth/oidc/link", session);
    configureUsable();
    provider.user = { sub: "stranger", email: null, username: "stranger" };
    let last = "";
    // Five free, then a delay: the seventh is told to wait.
    for (let i = 0; i < 7; i++) last = (await flow("/api/auth/oidc/login")).html;
    expect(last).toContain("Too many attempts");
    provider.reset();
    await Bun.sleep(1100);
    // The linked identity, once the delay is over, signs in and clears the count.
    expect((await flow("/api/auth/oidc/login")).res.status).toBe(200);
  });
});

describe("exchanges under way", () => {
  /** Make the next token request wait until released; later ones go straight through. */
  function holdNextExchange() {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    let reached!: () => void;
    const waiting = new Promise<void>(r => { reached = r; });
    let first = true;
    provider.tamper.duringToken = async () => {
      if (!first) return;
      first = false;
      reached();
      await gate;
    };
    return { waiting, release };
  }

  test("one sign-in waiting on the provider holds up neither another one nor the password", async () => {
    await flow("/api/auth/oidc/link", session);
    configureUsable();
    const held = holdNextExchange();
    const slow = begin("/api/auth/oidc/login").then(started => callback(started.callbackUrl!, started.binding!.pair));
    await held.waiting;
    try {
      // From the same address (in-process: the same "unknown" one), as behind the proxy.
      const other = await flow("/api/auth/oidc/login");
      expect(other.res.status).toBe(200);
      expect(setCookie(other.res, "anpan_session")).not.toBeNull();
      expect((await call("POST", "/api/auth/login", { body: { username, password } })).status).toBe(200);
    } finally {
      held.release();
    }
    expect((await slow).status).toBe(200);
  });
});

describe("refused callbacks and starts", () => {
  test("a callback from another browser, or a second time, is refused", async () => {
    configureUsable();
    const started = await begin("/api/auth/oidc/login");
    const stolen = await callback(started.callbackUrl!, null);
    expect(stolen.status).toBe(400);
    expect(await stolen.text()).toContain("started elsewhere");
    // Its state is spent: the right browser cannot finish it after that either.
    const again = await callback(started.callbackUrl!, started.binding!.pair);
    expect(await again.text()).toContain("expired");
  });

  test("an error from the provider is shown, and a callback with no state is not a flow", async () => {
    configureUsable();
    const started = await begin("/api/auth/oidc/login");
    const url = new URL(started.callbackUrl!);
    url.searchParams.delete("code");
    url.searchParams.set("error", "access_denied");
    url.searchParams.set("error_description", "The user said no <script>");
    const res = await callback(url.toString(), started.binding!.pair);
    const html = await res.text();
    expect(html).toContain("The user said no &#60;script&#62;");
    expect((await callback(`${ORIGIN}/api/auth/oidc/callback`)).status).toBe(400);
  });

  test("the callback is a GET that the cross-site guard lets through; a start from another site is not", async () => {
    configureUsable();
    const started = await begin("/api/auth/oidc/login");
    const res = await app.handle(new Request(started.callbackUrl!, { headers: { cookie: started.binding!.pair, origin: provider.issuer, referer: `${provider.issuer}/authorize` } }));
    // Reached the handler: refused as unlinked (nothing is linked here), not as cross-site.
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("not linked");
    const forged = await call("POST", "/api/auth/oidc/login", { body: {}, headers: { origin: "https://evil.example" } });
    expect(forged.status).toBe(403);
  });

  test("sign-in is only offered while turned on and tested; a start needs a page's Origin", async () => {
    configure({ enabled: true });   // on, but never tested
    expect((await call("POST", "/api/auth/oidc/login", { body: {} })).status).toBe(403);
    expect(await json(await call("GET", "/api/auth/methods"))).toMatchObject({ oidc: null });
    configureUsable();
    const bare = await app.handle(new Request(`${ORIGIN}/api/auth/oidc/login`, { method: "POST" }));
    expect(bare.status).toBe(400);
  });

  test("a sign-in that comes back after it was turned off is refused", async () => {
    await flow("/api/auth/oidc/link", session);
    configureUsable();
    const started = await begin("/api/auth/oidc/login");
    AuthSettings.save({ ...AuthSettings.get(), oidc: { ...AuthSettings.get().oidc, enabled: false } });
    const res = await callback(started.callbackUrl!, started.binding!.pair);
    expect(await res.text()).toContain("turned off");
    expect(setCookie(res, "anpan_session")).toBeNull();
  });

  test("a sign-in turned off, or moved to another client, while the provider exchange waits gets no session", async () => {
    await flow("/api/auth/oidc/link", session);
    const changes: [() => void, string][] = [
      [() => AuthSettings.save({ ...AuthSettings.get(), oidc: { ...AuthSettings.get().oidc, enabled: false } }), "turned off"],
      // Still on and tested, but for another client than the one this sign-in went to.
      [() => configure({ enabled: true, clientId: "another-client", verified: { issuer: provider.issuer, clientId: "another-client", secret: secretFingerprint(provider.clientSecret), at: Date.now() } }), "changed meanwhile"],
    ];
    for (const [change, expected] of changes) {
      configureUsable();
      provider.tamper.duringToken = change;
      const { res, html } = await flow("/api/auth/oidc/login");
      expect(html).toContain(expected);
      expect(setCookie(res, "anpan_session")).toBeNull();
      provider.tamper = {};
    }
  });

  test("API keys are refused by every route that is not the sign-in itself", async () => {
    const bearer = { authorization: "Bearer anpan_0123456789ab_x" };
    for (const [method, path] of [["GET", "/api/auth/oidc/links"], ["POST", "/api/auth/oidc/link"], ["POST", "/api/auth/oidc/test"], ["DELETE", "/api/auth/oidc/links/1"], ["GET", "/api/settings/auth"], ["PUT", "/api/settings/auth"]] as const) {
      const body = method === "GET" ? undefined : method === "PUT" ? SETTINGS_BODY : {};
      const res = await call(method, path, { cookie: session, headers: bearer, body });
      expect(res.status).toBe(403);
    }
  });
});

describe("OidcFlows", () => {
  test("a flow is taken once, expires, and the oldest go when full", () => {
    let now = 0;
    const flows = new OidcFlows(() => now, 1000, 3);
    const base = { intent: "login" as const, issuer: "i", clientId: "c", secret: "s", redirectUri: "r", codeVerifier: "v", nonce: "n", browserHash: "h" };
    flows.hold("a", base);
    expect(flows.take("a")).toMatchObject(base);
    expect(flows.take("a")).toBeNull();
    flows.hold("b", base);
    now = 1001;
    expect(flows.take("b")).toBeNull();
    for (const s of ["c", "d", "e", "f"]) flows.hold(s, base);
    expect(flows.size).toBe(3);
    expect(flows.take("c")).toBeNull();
    expect(flows.take("f")).not.toBeNull();
  });

  test("sign-in starts, which need no session, never push out a link or test", () => {
    const flows = new OidcFlows(() => 0, 1000, 3);
    const base = { issuer: "i", clientId: "c", secret: "s", redirectUri: "r", codeVerifier: "v", nonce: "n", browserHash: "h" };
    flows.hold("link", { ...base, intent: "link", userId: 1, sid: "x" });
    for (let i = 0; i < 10; i++) flows.hold(`login-${i}`, { ...base, intent: "login" });
    expect(flows.take("link")).toMatchObject({ intent: "link" });
    expect(flows.take("login-6")).toBeNull();
    expect(flows.take("login-7")).not.toBeNull();
    // Links and tests have a bound of their own.
    for (let i = 0; i < 4; i++) flows.hold(`test-${i}`, { ...base, intent: "test", userId: 1, sid: "x" });
    expect(flows.take("test-0")).toBeNull();
    expect(flows.take("login-9")).not.toBeNull();
  });

  test("endpoints: https or loopback http, a query allowed, no fragment or user name", () => {
    for (const ok of ["https://id.example.com/authorize?tenant=a", "http://127.0.0.1:1411/token", "http://localhost/jwks"]) {
      expect(endpointUsable(ok)).toBe(true);
    }
    for (const bad of [42, "", "/authorize", "http://id.example.com/authorize", "https://id.example.com/a#x", "https://u:p@id.example.com/a", "ftp://id.example.com/"]) {
      expect(endpointUsable(bad)).toBe(false);
    }
  });

  test("the PKCE challenge is RFC 7636's", () => {
    // Appendix B.
    expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
});
