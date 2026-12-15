import { Elysia, t, status } from "elysia";
import type { Cookie } from "elysia";
import { jwt } from "@elysiajs/jwt";
import { originGuard } from "./originGuard";
import { bearerCredential } from "../lib/api-key-auth";
import { AuthSettings, oidcClientIdentity, oidcConfigured, sameOidcClient, waysIn } from "../lib/auth-settings";
import { withAuthStateLock } from "../lib/auth-state-lock";
import { OidcError, oidcClient, randomToken } from "../lib/oidc";
import { FLOW_COOKIE, FLOW_COOKIE_PATH, callbackPage, hashBinding, oidcFlows } from "../lib/oidc-flows";
import type { OidcFlow, OidcIntent } from "../lib/oidc-flows";
import { reauthenticate } from "../lib/reauth";
import { clientUsesHttps, issueSession, verifySession } from "../lib/session-auth";
import type { JwtCtx } from "../lib/session-auth";
import { signInLimiter } from "../lib/sign-in-limiter";
import { guardContextFor } from "../lib/sign-in-reach";
import { OidcLinkStore } from "../stores/oidc-link-store";
import { SessionStore } from "../stores/session-store";
import { UserStore } from "../stores/user-store";

const cookieSchema = t.Cookie({
  anpan_session: t.Optional(t.String()),
  [FLOW_COOKIE]: t.Optional(t.String()),
});

/** The path the provider sends the browser back to, on whichever origin it started from. */
export const CALLBACK_PATH = "/api/auth/oidc/callback";

/** Where each kind of flow goes back to in the app when it worked. */
const DONE_PATH: Record<OidcIntent, string> = {
  login: "/",
  link:  "/account/security?oidc=linked",
  test:  "/settings/authentication?oidc=tested",
};

/** Where to go back to after a failure, and what to call the link. */
const BACK: Record<OidcIntent, { linkTo: string; linkLabel: string }> = {
  login: { linkTo: "/", linkLabel: "Back to sign in" },
  link:  { linkTo: "/account/security", linkLabel: "Back to Account" },
  test:  { linkTo: "/settings/authentication", linkLabel: "Back to Server settings" },
};

type FlowCookie = Pick<Cookie<string | undefined>, "value" | "httpOnly" | "sameSite" | "secure" | "maxAge" | "path">;
type Server = { requestIP(request: Request): { address: string } | null } | null;

/**
 * The origin the browser is on, as `scheme://host[:port]`, from the request's Origin header.
 * originGuard has already refused one that is not this server's (or a configured one), so it
 * is safe to send the provider back there. Null without one: a flow can only start from a page.
 */
function originOf(request: Request): string | null {
  const origin = request.headers.get("origin");
  if (!origin || origin === "null") return null;
  try { return new URL(origin).origin; } catch { return null; }
}

/**
 * Start a flow: hold it, bind it to this browser with a cookie, and answer the provider URL
 * for the page to navigate to. Answered rather than redirected so it starts from a POST, which
 * originGuard checks: no other site can start a sign-in in someone's browser.
 */
async function startFlow(
  intent: OidcIntent,
  request: Request,
  cookie: FlowCookie,
  who?: { userId: number; sid: string },
) {
  const { oidc } = AuthSettings.get();
  const origin = originOf(request);
  if (!origin) return status(400, { error: "Start this from the anpan-os page in a browser" });
  const redirectUri = `${origin}${CALLBACK_PATH}`;
  const state = randomToken();
  const nonce = randomToken();
  const codeVerifier = randomToken();
  const binding = randomToken();

  let url: string;
  try {
    url = await oidcClient.authorizationUrl(oidc, { redirectUri, state, nonce, codeVerifier });
  } catch (err) {
    if (err instanceof OidcError) return status(502, { error: err.message });
    throw err;
  }

  oidcFlows.hold(state, {
    intent, ...oidcClientIdentity(oidc), redirectUri, codeVerifier, nonce,
    browserHash: hashBinding(binding), userId: who?.userId, sid: who?.sid,
  });
  cookie.value = binding;
  cookie.httpOnly = true;
  // Lax, not Strict: it has to come back on the provider's cross-site redirect to the callback.
  cookie.sameSite = "lax";
  cookie.secure = clientUsesHttps(request);
  cookie.path = FLOW_COOKIE_PATH;
  cookie.maxAge = Math.ceil(oidcFlows.ttlMs / 1000);
  return { url };
}

/** The address of the connection itself; see the note on signInLimiter in routeAuth. */
const addressOf = (server: Server, request: Request) => server?.requestIP(request)?.address ?? "unknown";

/** The username slot the sign-in limiter uses for provider sign-ins: never a real username. */
const LIMITER_ACCOUNT = "~oidc";

/**
 * Sign-ins with the provider whose token exchange is under way, and the most there may be at
 * once. The exchange is a round trip of up to a few seconds per request, so it holds no
 * sign-in limiter reservation — that would hold up every other sign-in from the address,
 * which behind the reverse proxy is everyone's — and this bounds them instead.
 */
const MAX_LOGIN_EXCHANGES = 16;
let loginExchanges = 0;

/**
 * Sign-in with an OpenID Connect provider (such as Pocket ID), and linking an identity there to the
 * account. The link-once model: an identity signs in only once it was linked from Account →
 * Security by someone already signed in; no email or username claim is ever matched.
 *
 * Routes — under /api/auth/oidc:
 *   POST   /login        → { url }  public; only while sign-in with the provider is on and tested
 *   POST   /link         → { url }  browser session; the password unless signed in moments ago
 *   POST   /test         → { url }  browser session; a round trip that marks the settings tested
 *   GET    /links        → { configured, usable, label, links }: the session user's identities
 *   DELETE /links/:id    → unlink one; not the last way in from here
 *   GET    /callback     → where the provider sends the browser back: an HTML page
 */
export function oidcPlugin(jwtSecret: string) {
  return new Elysia({ prefix: "/api/auth/oidc" })
    // POSTs only: the callback is a GET and passes it, as it must — it is a cross-site
    // navigation by design, and is bound to its flow by state and cookie instead.
    .use(originGuard())
    .use(jwt({ name: "jwt", secret: jwtSecret, exp: "7d" }))
    .guard({ cookie: cookieSchema })

    .post("/login", async ({ request, cookie }) => {
      if (!AuthSettings.oidcUsable()) return status(403, { error: "Sign-in with the identity provider is not turned on" });
      return startFlow("login", request, cookie[FLOW_COOKIE]!);
    })

    .get("/callback", async ({ query, cookie, jwt: jwtCtx, request, server }) => {
      const state = typeof query.state === "string" ? query.state : "";
      const flow = state ? oidcFlows.take(state) : null;
      const bindingCookie = cookie[FLOW_COOKIE]!;
      const binding = bindingCookie.value;
      if (!flow) {
        return callbackPage({ ok: false, title: "This sign-in has expired", message: "It took too long, or was already finished. Start again from anpan-os.", ...BACK.login });
      }
      const back = BACK[flow.intent];
      // Bound to the browser that started it; see lib/oidc-flows.
      if (!binding || hashBinding(binding) !== flow.browserHash) {
        return callbackPage({ ok: false, title: "This sign-in was started elsewhere", message: "It was started in another browser, or another one was started since in this browser. Start again from anpan-os.", ...back });
      }
      // Spent. Cleared on its own path: a removal for "/" would leave it in place.
      bindingCookie.set({ value: "", path: FLOW_COOKIE_PATH, maxAge: 0, httpOnly: true, sameSite: "lax" });

      if (typeof query.error === "string") {
        const said = typeof query.error_description === "string" && query.error_description ? query.error_description : query.error;
        return callbackPage({ ok: false, title: "The identity provider did not sign you in", message: `It said: ${said.slice(0, 300)}`, ...back });
      }
      // RFC 9207: a provider that names itself must be the one this flow went to.
      if (typeof query.iss === "string" && query.iss !== flow.issuer) {
        return callbackPage({ ok: false, title: "Wrong identity provider", message: "The answer came from a provider other than the one configured.", ...back });
      }
      const code = typeof query.code === "string" ? query.code : "";
      if (!code) return callbackPage({ ok: false, title: "No sign-in code", message: "The identity provider sent the browser back without a code.", ...back });

      if (!sameClient(flow)) return callbackPage({ ...SETTINGS_CHANGED, ...back });

      return flow.intent === "login"
        ? finishLogin(flow, code, jwtCtx, cookie.anpan_session!, request, server)
        : finishForUser(flow, code);
    }, {
      query: t.Object({
        state: t.Optional(t.String({ maxLength: 256 })),
        code: t.Optional(t.String({ maxLength: 4096 })),
        iss: t.Optional(t.String({ maxLength: 1024 })),
        error: t.Optional(t.String({ maxLength: 256 })),
        error_description: t.Optional(t.String({ maxLength: 1024 })),
      }, { additionalProperties: true }),
    })

    // Everything below changes or shows how this account signs in: its browser session only.
    .resolve(async ({ jwt: jwtCtx, cookie: { anpan_session }, request }) => {
      if (bearerCredential(request) !== null) {
        return status(403, { error: "API keys cannot change how you sign in — sign in to the web UI" });
      }
      const session = await verifySession(jwtCtx, anpan_session!.value);
      if (!session) return status(401, { error: "Not authenticated" });
      return { session };
    })

    .post("/link", async ({ session, cookie, request, body, set }) => {
      if (!oidcConfigured(AuthSettings.get().oidc)) {
        return status(409, { error: "The identity provider is not set up: see Server settings → Authentication" });
      }
      // A linked identity is a new way in, like a passkey: a session alone may not add one.
      const who = await reauthenticate(session.user, session.sid, body?.password);
      if (!who.ok) {
        if (who.retryAfterS) set.headers["retry-after"] = String(who.retryAfterS);
        return status(who.status, { error: who.error, passwordRequired: true });
      }
      return startFlow("link", request, cookie[FLOW_COOKIE]!, { userId: session.user.id, sid: session.sid });
    }, { body: t.Optional(t.Object({ password: t.Optional(t.String({ maxLength: 1024 })) })) })

    .post("/test", async ({ session, cookie, request }) => {
      if (!oidcConfigured(AuthSettings.get().oidc)) return status(409, { error: "Save the issuer URL and client ID first" });
      return startFlow("test", request, cookie[FLOW_COOKIE]!, { userId: session.user.id, sid: session.sid });
    })

    // The links, and enough about the provider for Account → Security to offer linking.
    .get("/links", ({ session }) => {
      const { oidc } = AuthSettings.get();
      return {
        configured: oidcConfigured(oidc),
        usable: AuthSettings.oidcUsable(),
        label: oidc.label,
        links: OidcLinkStore.list(session.user.id).map(link => ({
          id: link.id,
          label: link.label,
          issuer: link.issuer,
          // A link at an issuer no longer configured signs nobody in until it is again.
          current: link.issuer === oidc.issuer,
          createdAt: link.createdAt,
          lastUsedAt: link.lastUsedAt,
        })),
      };
    })

    .delete("/links/:id", async ({ session, request, server, params }) => {
      const id = Number(params.id);
      const link = Number.isInteger(id) ? OidcLinkStore.findOwn(id, session.user.id) : null;
      if (!link) return status(404, { error: "Linked identity not found" });

      // Not the last way in from where the person is now. Under the lock a passkey removal
      // also takes, so the two cannot each count on the other and remove both.
      return withAuthStateLock(async () => {
        const settings = AuthSettings.get();
        const ctx = await guardContextFor(session.user.id, request, server);
        const without = { ...ctx, oidcLinksAt: (issuer: string) => ctx.oidcLinksAt(issuer) - (issuer === link.issuer ? 1 : 0) };
        if (waysIn(settings, ctx).length > 0 && waysIn(settings, without).length === 0) {
          return status(409, { error: "This is your only way to sign in from here: password sign-in works only on the local network, and you have no passkey for this address. Add one first, or unlink it from the local network." });
        }
        if (!OidcLinkStore.unlink(id, session.user.id)) return status(404, { error: "Linked identity not found" });
        console.log(`[auth] ${session.user.username} unlinked an identity at ${link.issuer}`);
        return { ok: true };
      });
    }, { params: t.Object({ id: t.String({ maxLength: 16 }) }) });
}

/** Whether the provider settings still name the issuer, client and secret a flow started with. */
function sameClient(flow: OidcFlow): boolean {
  return sameOidcClient(AuthSettings.get().oidc, flow);
}

const SETTINGS_CHANGED = {
  ok: false,
  title: "The settings changed meanwhile",
  message: "The identity provider's settings were changed while this was under way. Start again.",
} as const;

const TURNED_OFF = { ok: false, title: "Sign-in with the identity provider is off", message: "It was turned off while you were signing in." } as const;

const SIGNED_OUT = { ok: false, title: "You were signed out meanwhile", message: "Sign in again and start over." } as const;

/**
 * Sign in the linked user. Never asks for a two-factor code.
 *
 * Under the sign-in limiter's delays, which its failures count towards, but without holding
 * its reservations across the provider round trip; see {@link MAX_LOGIN_EXCHANGES}. A failure
 * here is not a guess at a secret — the code is the provider's, the state single-use and bound
 * to this browser — so concurrent callbacks are not the burst the reservations stop.
 */
async function finishLogin(
  flow: OidcFlow,
  code: string,
  jwtCtx: JwtCtx,
  sessionCookie: Parameters<typeof issueSession>[1],
  request: Request,
  server: Server,
): Promise<Response> {
  const back = BACK.login;
  if (!AuthSettings.oidcUsable()) return callbackPage({ ...TURNED_OFF, ...back });
  const ticket = signInLimiter.ticketFor(addressOf(server, request), LIMITER_ACCOUNT);
  const waitMs = signInLimiter.waitMs(ticket);
  if (waitMs > 0) {
    return callbackPage({ ok: false, title: "Too many attempts", message: `Try again in ${Math.ceil(waitMs / 1000)} s.`, ...back });
  }
  if (loginExchanges >= MAX_LOGIN_EXCHANGES) {
    return callbackPage({ ok: false, title: "Too many sign-ins at once", message: "Wait a moment, then start again.", ...back });
  }
  let identity;
  loginExchanges++;
  try {
    identity = await oidcClient.finish(AuthSettings.get().oidc, { code, redirectUri: flow.redirectUri, codeVerifier: flow.codeVerifier, nonce: flow.nonce });
  } catch (err) {
    signInLimiter.fail(ticket);
    if (err instanceof OidcError) return callbackPage({ ok: false, title: "Sign-in failed", message: err.message, ...back });
    throw err;
  } finally {
    loginExchanges--;
  }
  const link = OidcLinkStore.find(identity.issuer, identity.subject);
  const user = link ? await UserStore.findById(link.userId) : null;
  if (!link || !user) {
    signInLimiter.fail(ticket);
    console.log(`[auth] refused a sign-in by an unlinked identity at ${identity.issuer}`);
    return callbackPage({
      ok: false,
      title: "This account is not linked",
      message: `${identity.label ?? "This identity"} is not linked to anpan-os. Sign in another way, then link it in Account → Security.`,
      ...back,
    });
  }
  // Checked again after the round trip to the provider: sign-in with it may have been
  // turned off, or pointed at another provider or client, while the exchange was waiting.
  if (!AuthSettings.oidcUsable()) return callbackPage({ ...TURNED_OFF, ...back });
  if (!sameClient(flow)) return callbackPage({ ...SETTINGS_CHANGED, ...back });
  signInLimiter.succeed(ticket);
  await issueSession(jwtCtx, sessionCookie, user, request);
  OidcLinkStore.touch(link.id);
  return callbackPage({ ok: true, title: "Signed in", message: "Taking you to anpan-os…", continueTo: DONE_PATH.login });
}

/** A link or a test, for the user and session that started it. */
async function finishForUser(flow: OidcFlow, code: string): Promise<Response> {
  const back = BACK[flow.intent];
  // The session that started it must still be there: signed out meanwhile, nothing is done.
  const { userId, sid } = flow;
  if (userId === undefined || sid === undefined || !(await SessionStore.isActive(sid, userId))) {
    return callbackPage({ ...SIGNED_OUT, ...back });
  }
  let identity;
  try {
    identity = await oidcClient.finish(AuthSettings.get().oidc, { code, redirectUri: flow.redirectUri, codeVerifier: flow.codeVerifier, nonce: flow.nonce });
  } catch (err) {
    if (err instanceof OidcError) {
      return callbackPage({ ok: false, title: flow.intent === "test" ? "The test failed" : "Linking failed", message: err.message, ...back });
    }
    throw err;
  }
  // And again after the round trip, which can take a while: a sign-out while it waited
  // cancels the link or test as one before it does, and so does a change of provider, client
  // or secret — the identity would be linked at the old provider, the old settings proven.
  if (!(await SessionStore.isActive(sid, userId))) return callbackPage({ ...SIGNED_OUT, ...back });
  if (!sameClient(flow)) return callbackPage({ ...SETTINGS_CHANGED, ...back });

  if (flow.intent === "link") {
    const outcome = OidcLinkStore.link(userId, identity.issuer, identity.subject, identity.label);
    if (outcome === "taken") {
      return callbackPage({ ok: false, title: "Already linked elsewhere", message: `${identity.label ?? "This identity"} is linked to another account.`, ...back });
    }
    console.log(`[auth] linked an identity at ${identity.issuer} (${identity.label ?? identity.subject})`);
  }
  // A link is a round trip too: it proves the settings as well as a test does.
  AuthSettings.markVerified(flow);
  return callbackPage({
    ok: true,
    title: flow.intent === "test" ? "The test worked" : "Linked",
    message: flow.intent === "test"
      ? `Signed in at the provider as ${identity.label ?? identity.subject}. Taking you back…`
      : `${identity.label ?? "Your identity"} can now sign you in. Taking you back…`,
    continueTo: DONE_PATH[flow.intent],
  });
}
