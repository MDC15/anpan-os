import { Elysia, t, status } from "elysia";
import { jwt } from "@elysiajs/jwt";
import { originGuard } from "./originGuard";
import { bearerCredential } from "../lib/api-key-auth";
import {
  AuthSettings, OIDC_CLIENT_ID_MAX, OIDC_ISSUER_MAX, OIDC_LABEL_MAX, OIDC_SECRET_MAX,
  applyInput, oidcConfigured, oidcUsable, oidcVerified, settingsProblem, waysIn,
} from "../lib/auth-settings";
import type { GuardContext, StoredAuthSettings } from "../lib/auth-settings";
import { withAuthStateLock } from "../lib/auth-state-lock";
import { oidcClient } from "../lib/oidc";
import { reauthenticate } from "../lib/reauth";
import { verifySession } from "../lib/session-auth";
import { guardContextFor } from "../lib/sign-in-reach";
import { SessionStore } from "../stores/session-store";

const cookieSchema = t.Cookie({ anpan_session: t.Optional(t.String()) });

/**
 * The settings as the page sees them: never the client secret, only whether there is one;
 * what config.toml locks; whether the provider is proven; and what holds where the person is.
 */
function view(settings: StoredAuthSettings, ctx: GuardContext) {
  const { oidc } = settings;
  return {
    settings: {
      passwordScope: settings.passwordScope,
      passkeys: settings.passkeys,
      requireTwoFactor: settings.requireTwoFactor,
      oidc: {
        enabled: oidc.enabled,
        issuer: oidc.issuer,
        clientId: oidc.clientId,
        hasClientSecret: oidc.clientSecret !== "",
        label: oidc.label,
      },
    },
    locks: ctx.locks,
    oidcStatus: {
      configured: oidcConfigured(oidc),
      verified: oidcVerified(oidc),
      verifiedAt: oidcVerified(oidc) ? oidc.verified!.at : null,
      usable: oidcUsable(oidc),
      linked: oidc.issuer ? ctx.oidcLinksAt(oidc.issuer) : 0,
    },
    here: {
      local: ctx.local,
      hasTotp: ctx.hasTotp,
      passkey: ctx.hostname !== null && ctx.passkeyHosts.includes(ctx.hostname),
      waysIn: waysIn(settings, ctx),
    },
  };
}

/**
 * Server settings — one section for now, Authentication. Further sections go under the same
 * prefix, which API keys can never reach (lib/api-key-scope): they change who can get in.
 *
 * Routes — under /api/settings, browser session only:
 *   GET /auth  → the authentication settings; see {@link view}
 *   PUT /auth  → save them; the password unless signed in moments ago. Refused when invalid,
 *                or when it would leave no way to sign in from where the request comes from.
 */
export function serverSettingsPlugin(jwtSecret: string) {
  return new Elysia({ prefix: "/api/settings" })
    .use(originGuard())
    .use(jwt({ name: "jwt", secret: jwtSecret, exp: "7d" }))
    .guard({ cookie: cookieSchema })
    .resolve(async ({ jwt: jwtCtx, cookie: { anpan_session }, request }) => {
      if (bearerCredential(request) !== null) {
        return status(403, { error: "API keys cannot change server settings — sign in to the web UI" });
      }
      const session = await verifySession(jwtCtx, anpan_session.value);
      if (!session) return status(401, { error: "Not authenticated" });
      return { session };
    })

    // A same-origin GET carries no Origin: the view may read the page's address from Host.
    .get("/auth", async ({ session, request, server }) =>
      view(AuthSettings.get(), await guardContextFor(session.user.id, request, server, { forDisplay: true })))

    .put("/auth", async ({ session, body, request, server, set }) => {
      // Who gets in is changed here: a stolen session alone must not be enough to open it up.
      const who = await reauthenticate(session.user, session.sid, body.password);
      if (!who.ok) {
        if (who.retryAfterS) set.headers["retry-after"] = String(who.retryAfterS);
        return status(who.status, { error: who.error, passwordRequired: true });
      }
      // Checked and saved under the lock that removing a way in also takes: what the guard
      // counts on (a passkey, a link, two-factor sign-in) cannot go while this is decided.
      return withAuthStateLock(async () => {
        const ctx = await guardContextFor(session.user.id, request, server);
        const current = AuthSettings.get();
        const next = applyInput(current, body, ctx.locks);
        const problem = settingsProblem(current, next, ctx);
        if (problem) return status(422, { error: problem });

        // The session again, right before the save with no await between: a password change
        // while the password above was checked, or the guard's reads, ends this session and must
        // win over a policy change made from it. As two-factor disable does (TwoFactorStore).
        if (!SessionStore.holds(session.user.id, { sid: session.sid, tokenVersion: session.user.tokenVersion ?? 0 })) {
          return status(401, { error: "You were signed out meanwhile — sign in again" });
        }
        AuthSettings.save(next);
        // A new issuer is read afresh, not from what was discovered for the old one.
        if (next.oidc.issuer !== current.oidc.issuer) oidcClient.forget();
        console.log(`[auth] ${session.user.username} changed the authentication settings: `
          + `password ${next.passwordScope}, passkeys ${next.passkeys ? "on" : "off"}, `
          + `two-factor ${next.requireTwoFactor ? "required" : "optional"}, `
          + `identity provider ${next.oidc.enabled ? "on" : "off"}`);
        return view(AuthSettings.get(), ctx);
      });
    }, {
      body: t.Object({
        password: t.Optional(t.String({ maxLength: 1024 })),
        passwordScope: t.Union([t.Literal("everywhere"), t.Literal("local")]),
        passkeys: t.Boolean(),
        requireTwoFactor: t.Boolean(),
        oidc: t.Object({
          enabled: t.Boolean(),
          issuer: t.String({ maxLength: OIDC_ISSUER_MAX }),
          clientId: t.String({ maxLength: OIDC_CLIENT_ID_MAX }),
          clientSecret: t.Optional(t.String({ maxLength: OIDC_SECRET_MAX })),
          clearClientSecret: t.Optional(t.Boolean()),
          label: t.String({ maxLength: OIDC_LABEL_MAX }),
        }),
      }),
    });
}
