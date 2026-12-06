import { Elysia, t, status } from "elysia";
import { jwt } from "@elysiajs/jwt";
import { renderSVG } from "uqr";
import { bearerCredential } from "../lib/api-key-auth";
import { reauthenticate } from "../lib/reauth";
import { verifySession } from "../lib/session-auth";
import { newRecoveryCodes, newTotpSecret, matchTotp, otpauthUri } from "../lib/totp";
import { TwoFactorStore } from "../stores/two-factor-store";
import { originGuard } from "./originGuard";

const cookieSchema = t.Cookie({ anpan_session: t.Optional(t.String()) });

/** A secret shown for setting up, waiting for its first code. Per session, ten minutes. */
const SETUP_MS = 10 * 60_000;
const pendingSetups = new Map<string, { userId: number; secret: string; expiresAt: number }>();

const passwordField = t.Optional(t.String({ maxLength: 1024 }));
const codeField = t.String({ minLength: 1, maxLength: 64 });

/**
 * Two-factor sign-in with an authenticator app, for the signed-in browser.
 *
 * Routes — under /api/auth/2fa, browser session only:
 *   GET  /                → { enabled, recoveryCodesLeft }
 *   POST /setup           → { secret, uri, qr } — a new secret to scan; not on until /enable
 *   POST /enable          → { recoveryCodes } — the first code proves the app has it
 *   POST /disable         → { ok } — needs a code from the app, or a recovery code
 *   POST /recovery-codes  → { recoveryCodes } — new ones in place of all the old
 *
 * Each change asks again who is there: the password, or a session that began moments ago
 * (lib/reauth). Turning it off or replacing the codes also wants a current code, so a
 * password alone, written down somewhere, does not undo it.
 */
export function twoFactorPlugin(jwtSecret: string) {
  return new Elysia({ prefix: "/api/auth/2fa" })
    .use(originGuard())
    .use(jwt({ name: "jwt", secret: jwtSecret, exp: "7d" }))
    .guard({ cookie: cookieSchema })
    .resolve(async ({ jwt: jwtCtx, cookie: { anpan_session }, request }) => {
      if (bearerCredential(request) !== null) {
        return status(403, { error: "API keys cannot change how you sign in — sign in to the web UI" });
      }
      const session = await verifySession(jwtCtx, anpan_session.value);
      if (!session) return status(401, { error: "Not authenticated" });
      return { session };
    })

    .get("/", ({ session }) => TwoFactorStore.status(session.user.id))

    .post("/setup", async ({ session, body, set }) => {
      if (await TwoFactorStore.isEnabled(session.user.id)) return status(409, { error: "Two-factor sign-in is already on" });
      const who = await reauthenticate(session.user, session.sid, body.password);
      if (!who.ok) {
        if (who.retryAfterS) set.headers["retry-after"] = String(who.retryAfterS);
        return status(who.status, { error: who.error, passwordRequired: true });
      }
      const secret = newTotpSecret();
      pendingSetups.set(session.sid, { userId: session.user.id, secret, expiresAt: Date.now() + SETUP_MS });
      const uri = otpauthUri("anpan-os", session.user.username, secret);
      return { secret, uri, qr: renderSVG(uri, { ecc: "M", border: 2 }) };
    }, { body: t.Object({ password: passwordField }) })

    .post("/enable", ({ session, body }) => {
      const pending = pendingSetups.get(session.sid);
      if (!pending || pending.expiresAt < Date.now() || pending.userId !== session.user.id) {
        pendingSetups.delete(session.sid);
        return status(409, { error: "Setting up has expired — start again" });
      }
      const step = matchTotp(pending.secret, body.code, Date.now(), null);
      if (step === null) return status(400, { error: "That code is not right. Check the time on your phone, and try the next code." });
      pendingSetups.delete(session.sid);
      const recoveryCodes = newRecoveryCodes();
      TwoFactorStore.enable(session.user.id, pending.secret, step, recoveryCodes);
      console.log(`[auth] two-factor sign-in turned on for ${session.user.username}`);
      return { recoveryCodes };
    }, { body: t.Object({ code: codeField }) })

    .post("/disable", async ({ session, body, set }) => {
      const who = await reauthenticate(session.user, session.sid, body.password);
      if (!who.ok) {
        if (who.retryAfterS) set.headers["retry-after"] = String(who.retryAfterS);
        return status(who.status, { error: who.error, passwordRequired: true });
      }
      if (!TwoFactorStore.verify(session.user.id, body.code)) return status(400, { error: "That code is not right" });
      TwoFactorStore.disable(session.user.id);
      console.log(`[auth] two-factor sign-in turned off for ${session.user.username}`);
      return { ok: true };
    }, { body: t.Object({ password: passwordField, code: codeField }) })

    .post("/recovery-codes", async ({ session, body, set }) => {
      const who = await reauthenticate(session.user, session.sid, body.password);
      if (!who.ok) {
        if (who.retryAfterS) set.headers["retry-after"] = String(who.retryAfterS);
        return status(who.status, { error: who.error, passwordRequired: true });
      }
      if (!TwoFactorStore.verify(session.user.id, body.code)) return status(400, { error: "That code is not right" });
      const recoveryCodes = newRecoveryCodes();
      TwoFactorStore.replaceRecoveryCodes(session.user.id, recoveryCodes);
      return { recoveryCodes };
    }, { body: t.Object({ password: passwordField, code: codeField }) });
}
