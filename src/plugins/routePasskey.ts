import { Elysia, t } from "elysia";
import { jwt } from "@elysiajs/jwt";
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import type {
  RegistrationResponseJSON,
  AuthenticationResponseJSON,
} from "@simplewebauthn/server";
import { AuthSettings } from "../lib/auth-settings";
import { withAuthStateLock } from "../lib/auth-state-lock";
import { requestIsLocal } from "../lib/request-locality";
import { OidcLinkStore } from "../stores/oidc-link-store";
import { avatarUrlOf } from "../lib/avatar";
import { authGuard } from "./authGuard";
import { originGuard } from "./originGuard";
import { UserStore } from "../stores/user-store";
import { issueSession, verifySession } from "../lib/session-auth";
import { reauthenticate } from "../lib/reauth";
import { PasskeyStore } from "../stores/passkey-store";

const RP_NAME = "anpan-os";

// ─── In-memory challenge store ────────────────────────────────────────────────
// Challenges expire after 5 minutes. Keyed by a random nonce sent to the client.

interface PendingChallenge {
  challenge: string;
  userId?:   number;   // set for registration; absent for login
  rpId:      string;
  expiresAt: number;
}

const pending = new Map<string, PendingChallenge>();

/** Remove expired challenges (called on each options request). */
function pruneExpired() {
  const now = Date.now();
  for (const [k, v] of pending) {
    if (v.expiresAt < now) pending.delete(k);
  }
}

/** Extract rpId (hostname only, no port) from an Origin header value. */
function rpIdFromOrigin(origin: string): string {
  try {
    return new URL(origin).hostname;
  } catch {
    return origin;
  }
}

/** Whether passkey_allowed_origins permits the request origin; the lockout guard uses the same rule. */
const originAllowed = (origin: string) => AuthSettings.passkeyOriginAllowed(origin);

// ─── Cookie schema (same as authPlugin) ──────────────────────────────────────

const cookieSchema = t.Cookie({ anpan_session: t.Optional(t.String()) });


// ─── Plugin factory ───────────────────────────────────────────────────────────

/**
 * Passkey (WebAuthn) plugin.
 *
 * Routes — all under /api/auth/passkey:
 *   POST /register-options    → generate registration challenge (session required, and the
 *                               password unless the session began moments ago: lib/reauth)
 *   POST /register-verify     → verify + store new credential  (session required)
 *   POST /login-options       → generate authentication challenge (public)
 *   POST /login-verify        → verify assertion → issue JWT cookie (public)
 *   GET  /credentials         → list user's passkeys (session required)
 *   PATCH  /credentials/:id   → rename a passkey (session required)
 *   DELETE /credentials/:id   → remove a passkey (session required); not the last one where
 *                               neither the password nor a linked identity provider works
 *                               from here, which would lock the user out
 */
export function passkeyPlugin(jwtSecret: string) {
  const guard = authGuard(jwtSecret);

  return new Elysia({ prefix: "/api/auth/passkey" })
    // Its login routes are public, so they take the cross-site check directly.
    .use(originGuard())
    .use(jwt({ name: "jwt", secret: jwtSecret, exp: "7d" }))

    // ── Login options (public) ────────────────────────────────────────────────
    .post("/login-options", async ({ request, set }) => {
      if (!AuthSettings.passkeysOn()) {
        set.status = 403;
        return { error: "Passkey auth is disabled" };
      }

      const origin = request.headers.get("origin") ?? "";
      if (!originAllowed(origin)) {
        set.status = 403;
        return { error: `Origin "${origin}" is not in passkey_allowed_origins` };
      }

      pruneExpired();
      const rpId = rpIdFromOrigin(origin);

      const options = await generateAuthenticationOptions({
        rpID:             rpId,
        userVerification: "preferred",
        // No allowCredentials — let the browser show all resident keys for this rpId.
      });

      const nonce = crypto.randomUUID();
      pending.set(nonce, {
        challenge: options.challenge,
        rpId,
        expiresAt: Date.now() + 5 * 60 * 1000,
      });

      return { nonce, options };
    })

    // ── Login verify (public) ─────────────────────────────────────────────────
    .post(
      "/login-verify",
      async ({ body, jwt: jwtCtx, cookie: { anpan_session }, request, set }) => {
        if (!AuthSettings.passkeysOn()) {
          set.status = 403;
          return { error: "Passkey auth is disabled" };
        }

        const origin = request.headers.get("origin") ?? "";
        if (!originAllowed(origin)) {
          set.status = 403;
          return { error: `Origin "${origin}" is not in passkey_allowed_origins` };
        }

        const entry = pending.get(body.nonce);
        if (!entry || entry.expiresAt < Date.now()) {
          set.status = 400;
          return { error: "Challenge expired or not found — start over" };
        }
        pending.delete(body.nonce);

        const authResponse = body.response as AuthenticationResponseJSON;
        const passkey = await PasskeyStore.findByCredentialId(authResponse.id);
        if (!passkey) {
          set.status = 401;
          return { error: "Unknown credential" };
        }

        let verification;
        try {
          verification = await verifyAuthenticationResponse({
            response:          authResponse,
            expectedChallenge: entry.challenge,
            expectedOrigin:    origin,
            expectedRPID:      passkey.rpId,
            credential: {
              id:        passkey.credentialId,
              publicKey: Buffer.from(passkey.publicKey, "base64url"),
              counter:   passkey.counter,
            },
            requireUserVerification: false,
          });
        } catch (err) {
          set.status = 401;
          return { error: err instanceof Error ? err.message : "Verification failed" };
        }

        if (!verification.verified) {
          set.status = 401;
          return { error: "Authentication not verified" };
        }

        // Checked again once verified, and the session issued, under the lock a settings save
        // takes: passkeys turned off while this was verified must not still sign someone in.
        return withAuthStateLock(async () => {
          if (!AuthSettings.passkeysOn()) {
            set.status = 403;
            return { error: "Passkey auth is disabled" };
          }
          await PasskeyStore.updateCounter(passkey.id, verification.authenticationInfo.newCounter);

          const dbUser = await UserStore.findById(passkey.userId);
          if (!dbUser) { set.status = 500; return { error: "User not found" }; }

          await issueSession(jwtCtx, anpan_session, dbUser, request);

          return { ok: true, username: dbUser.username, avatarUrl: avatarUrlOf(dbUser) };
        });
      },
      {
        cookie: cookieSchema,
        body:   t.Object({ nonce: t.String(), response: t.Any() }),
      },
    )

    // ── Protected routes (session required) ──────────────────────────────────
    .use(guard)

    // ── Register options ─────────────────────────────────────────────────────
    .post("/register-options", async ({ user, request, set, body, jwt: jwtCtx, cookie: { anpan_session } }) => {
      if (!AuthSettings.passkeysOn()) {
        set.status = 403;
        return { error: "Passkey auth is disabled" };
      }

      const origin = request.headers.get("origin") ?? "";
      if (!originAllowed(origin)) {
        set.status = 403;
        return { error: `Origin "${origin}" is not in passkey_allowed_origins` };
      }

      // A new passkey is a way in that skips the authenticator app, so the session alone is
      // not enough to add one. Only a browser session gets here: API keys are refused by
      // the scope table for everything under /api/auth.
      const session = await verifySession(jwtCtx, anpan_session.value);
      if (!session) { set.status = 401; return { error: "Not authenticated" }; }
      const who = await reauthenticate(session.user, session.sid, body?.password);
      if (!who.ok) {
        set.status = who.status;
        if (who.retryAfterS) set.headers["retry-after"] = String(who.retryAfterS);
        return { error: who.error, passwordRequired: true };
      }

      pruneExpired();
      const rpId = rpIdFromOrigin(origin);
      const dbUser = await UserStore.findByUsername(user.username);
      if (!dbUser) { set.status = 404; return { error: "User not found" }; }

      const existingCreds = await PasskeyStore.findByUserId(dbUser.id);

      const options = await generateRegistrationOptions({
        rpName:    RP_NAME,
        rpID:      rpId,
        userName:  dbUser.username,
        attestationType: "none",
        excludeCredentials: existingCreds.map(pk => ({ id: pk.credentialId })),
        authenticatorSelection: {
          residentKey:      "preferred",
          userVerification: "preferred",
        },
      });

      const nonce = crypto.randomUUID();
      pending.set(nonce, {
        challenge: options.challenge,
        userId:    dbUser.id,
        rpId,
        expiresAt: Date.now() + 5 * 60 * 1000,
      });

      return { nonce, options };
    }, {
      cookie: cookieSchema,
      body: t.Optional(t.Object({ password: t.Optional(t.String({ maxLength: 1024 })) })),
    })

    // ── Register verify ──────────────────────────────────────────────────────
    .post(
      "/register-verify",
      async ({ body, request, set }) => {
        if (!AuthSettings.passkeysOn()) {
          set.status = 403;
          return { error: "Passkey auth is disabled" };
        }

        const origin = request.headers.get("origin") ?? "";
        if (!originAllowed(origin)) {
          set.status = 403;
          return { error: `Origin "${origin}" is not in passkey_allowed_origins` };
        }

        const entry = pending.get(body.nonce);
        if (!entry || entry.expiresAt < Date.now()) {
          set.status = 400;
          return { error: "Challenge expired or not found — start over" };
        }
        pending.delete(body.nonce);

        let verification;
        try {
          verification = await verifyRegistrationResponse({
            response:          body.response as RegistrationResponseJSON,
            expectedChallenge: entry.challenge,
            expectedOrigin:    origin,
            expectedRPID:      entry.rpId,
            requireUserVerification: false,
          });
        } catch (err) {
          set.status = 400;
          return { error: err instanceof Error ? err.message : "Verification failed" };
        }

        if (!verification.verified || !verification.registrationInfo) {
          set.status = 400;
          return { error: "Registration not verified" };
        }

        if (!entry.userId) {
          set.status = 400;
          return { error: "Invalid registration state — userId missing" };
        }

        const { credential } = verification.registrationInfo;
        const userId = entry.userId;

        // As for sign-in: checked again once verified, and stored under the settings lock.
        return withAuthStateLock(async () => {
          if (!AuthSettings.passkeysOn()) {
            set.status = 403;
            return { error: "Passkey auth is disabled" };
          }
          await PasskeyStore.create({
            userId,
            credentialId: credential.id,
            publicKey:    Buffer.from(credential.publicKey).toString("base64url"),
            counter:      credential.counter,
            rpId:         entry.rpId,
            deviceName:   body.deviceName?.trim() || undefined,
          });

          return { ok: true };
        });
      },
      {
        body: t.Object({
          nonce:      t.String(),
          response:   t.Any(),
          deviceName: t.Optional(t.String({ maxLength: 64 })),
        }),
      },
    )

    // ── List credentials ─────────────────────────────────────────────────────
    .get("/credentials", async ({ user }) => {
      const dbUser = await UserStore.findByUsername(user.username);
      if (!dbUser) return [];
      const creds = await PasskeyStore.findByUserId(dbUser.id);
      return creds.map(pk => ({
        id:          pk.id,
        deviceName:  pk.deviceName,
        rpId:        pk.rpId,
        createdAt:   pk.createdAt,
        lastUsedAt:  pk.lastUsedAt,
      }));
    })

    // ── Rename credential ────────────────────────────────────────────────────
    .patch(
      "/credentials/:id",
      async ({ user, params, body, set }) => {
        const dbUser = await UserStore.findByUsername(user.username);
        if (!dbUser) { set.status = 404; return { error: "User not found" }; }
        const name = body.deviceName.trim();
        if (!name) { set.status = 422; return { error: "Name is required" }; }
        // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
        if (/[\u0000-\u001f\u007f]/.test(name)) { set.status = 422; return { error: "Name must not contain control characters" }; }
        if (!(await PasskeyStore.rename(Number(params.id), dbUser.id, name))) {
          set.status = 404;
          return { error: "Credential not found" };
        }
        return { ok: true };
      },
      { params: t.Object({ id: t.String() }), body: t.Object({ deviceName: t.String({ maxLength: 64 }) }) },
    )

    // ── Delete credential ────────────────────────────────────────────────────
    .delete(
      "/credentials/:id",
      async ({ user, params, set, request, server }) => {
        const dbUser = await UserStore.findByUsername(user.username);
        if (!dbUser) { set.status = 404; return { error: "User not found" }; }
        // Under the lock an unlink also takes: each counts on the other way in still being
        // there, so the two at once must not both go through.
        return withAuthStateLock(async () => {
          // Where the password does not work from here — turned off in config.toml, or limited
          // to the local network and this is not it — and no linked identity provider does
          // either, passkeys are the only way in, and the last one for this address must stay.
          const passwordHere = AuthSettings.passwordAllowed(requestIsLocal(request, server));
          const settings = AuthSettings.get();
          const oidcHere = AuthSettings.oidcUsable() && OidcLinkStore.countAt(dbUser.id, settings.oidc.issuer) > 0;
          if (!passwordHere && !oidcHere) {
            const why = AuthSettings.locks().password ? "password sign-in is turned off" : "password sign-in works only on the local network";
            // The address of the page that sent it. A request with no Origin is not from a browser
            // page, and nothing else it carries can be trusted for this: Host and X-Forwarded-Host
            // are the client's to set, and the URL is the internal address behind a proxy. Then
            // every address is kept: null protects the removed passkey's own.
            const origin = request.headers.get("origin");
            const here = origin ? rpIdFromOrigin(origin) : null;
            const outcome = PasskeyStore.deleteUnlessLast(Number(params.id), dbUser.id, here);
            if (outcome === "last") {
              set.status = 409;
              return { error: `This is your only way to sign in from here: ${why}. Add another passkey first.` };
            }
            if (outcome === "last-here") {
              set.status = 409;
              return { error: `This is the only passkey that works at this address, and ${why}. Add another one here first.` };
            }
            if (outcome === "missing") { set.status = 404; return { error: "Credential not found" }; }
            return { ok: true };
          }
          const deleted = await PasskeyStore.delete(Number(params.id), dbUser.id);
          if (!deleted) { set.status = 404; return { error: "Credential not found" }; }
          return { ok: true };
        });
      },
      { params: t.Object({ id: t.String() }) },
    );
}
