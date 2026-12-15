import { Elysia, t, status } from "elysia";
import { jwt } from "@elysiajs/jwt";
import { renderSVG } from "uqr";
import { bearerCredential } from "../lib/api-key-auth";
import { reauthenticate } from "../lib/reauth";
import { verifySession, type ActiveSession } from "../lib/session-auth";
import { newRecoveryCodes, newTotpSecret, matchTotp, otpauthUri } from "../lib/totp";
import { TwoFactorStore, type Outcome } from "../stores/two-factor-store";
import { originGuard } from "./originGuard";
import { twoFactorSignIns } from "../lib/two-factor-signin";
import { AuthSettings } from "../lib/auth-settings";
import { withAuthStateLock } from "../lib/auth-state-lock";

const cookieSchema = t.Cookie({ anpan_session: t.Optional(t.String()) });

/**
 * Secrets shown for setting up, waiting for their first code: ten minutes, by an id the page
 * gets with the QR code. By id, not by session: two tabs each finish the one they show.
 */
const SETUP_MS = 10 * 60_000;
const pendingSetups = new Map<string, { sid: string; userId: number; secret: string; expiresAt: number }>();

/**
 * A change made with a code while signed in, under the same per-account limit on wrong codes
 * as signing in: a session is no licence to guess. `change` checks the code and makes the change
 * in one transaction. Null when it was done; otherwise the answer to send. Exported for tests.
 */
export function withCode(
  userId: number,
  set: { headers: Record<string, string | number> },
  change: () => Outcome,
) {
  const key = `2fa|${userId}`;
  const wait = twoFactorSignIns.throttle.acquire(key);
  if (wait > 0) {
    const seconds = Math.ceil(wait / 1000);
    set.headers["retry-after"] = String(seconds);
    return status(429, { error: `Too many wrong codes — try again in ${seconds} s` });
  }
  try {
    const outcome = change();
    if (outcome === "wrong") {
      twoFactorSignIns.throttle.recordFailure(key);
      return status(400, { error: "That code is not right" });
    }
    // Signed out before any code was checked: neither a right code nor a wrong one, so the
    // account's wrong-code delay is left as it was.
    if (outcome === "signed-out") return status(401, { error: "You were signed out meanwhile" });
    twoFactorSignIns.throttle.recordSuccess(key);
    return null;
  } finally {
    twoFactorSignIns.throttle.release(key);
  }
}

/** The session, and the password version it was verified at; see TwoFactorStore's Asker. */
const askerOf = (session: ActiveSession) => ({ sid: session.sid, tokenVersion: session.user.tokenVersion ?? 0 });

const REQUIRED_BY_SERVER =
  "This server requires two-factor sign-in with the password. Turn that off in Server settings → Authentication first.";

const passwordField = t.Optional(t.String({ maxLength: 1024 }));
const codeField = t.String({ minLength: 1, maxLength: 64 });

/**
 * Two-factor sign-in with an authenticator app, for the signed-in browser.
 *
 * Routes — under /api/auth/2fa, browser session only:
 *   GET  /                → { enabled, recoveryCodesLeft }
 *   POST /setup           → { secret, uri, qr } — a new secret to scan; not on until /enable
 *   POST /enable          → { recoveryCodes } — the first code proves the app has it
 *   POST /disable         → { ok } — needs a code from the app, or a recovery code; refused
 *                           while Server settings require two-factor sign-in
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
      // Setups never finished are dropped once expired, so they do not pile up for ever.
      const now = Date.now();
      for (const [id, entry] of pendingSetups) if (entry.expiresAt < now) pendingSetups.delete(id);
      const secret = newTotpSecret();
      const setupId = crypto.randomUUID();
      pendingSetups.set(setupId, { sid: session.sid, userId: session.user.id, secret, expiresAt: now + SETUP_MS });
      const uri = otpauthUri("anpan-os", session.user.username, secret);
      return { setupId, secret, uri, qr: renderSVG(uri, { ecc: "M", border: 2 }) };
    }, { body: t.Object({ password: passwordField }) })

    .post("/enable", ({ session, body }) => {
      const pending = pendingSetups.get(body.setupId);
      if (!pending || pending.expiresAt < Date.now() || pending.sid !== session.sid || pending.userId !== session.user.id) {
        return status(409, { error: "Setting up has expired — start again" });
      }
      const step = matchTotp(pending.secret, body.code, Date.now(), null);
      if (step === null) return status(400, { error: "That code is not right. Check the time on your phone, and try the next code." });
      const recoveryCodes = newRecoveryCodes();
      // Kept until there is an answer: a write that failed outright can be tried again.
      const enabled = TwoFactorStore.enable(session.user.id, pending.secret, step, recoveryCodes, askerOf(session));
      // Done, or overtaken: none of this session's setups is any use now.
      for (const [id, entry] of pendingSetups) if (entry.sid === session.sid) pendingSetups.delete(id);
      if (!enabled) return status(409, { error: "Two-factor sign-in was turned on meanwhile, or you were signed out" });
      console.log(`[auth] two-factor sign-in turned on for ${session.user.username}`);
      return { recoveryCodes };
    }, { body: t.Object({ setupId: t.String({ maxLength: 64 }), code: codeField }) })

    .post("/disable", async ({ session, body, set }) => {
      // Refused before the password is asked for: no answer would change it.
      if (AuthSettings.get().requireTwoFactor) return status(409, { error: REQUIRED_BY_SERVER });
      const who = await reauthenticate(session.user, session.sid, body.password);
      if (!who.ok) {
        if (who.retryAfterS) set.headers["retry-after"] = String(who.retryAfterS);
        return status(who.status, { error: who.error, passwordRequired: true });
      }
      // Checked again, and turned off, under the lock a settings save holds: the requirement
      // may have been saved while the password was checked, and a save that is requiring it
      // now must not see two-factor still on and then have it go.
      const refused = await withAuthStateLock(async () => {
        if (AuthSettings.get().requireTwoFactor) return status(409, { error: REQUIRED_BY_SERVER });
        return withCode(session.user.id, set, () => TwoFactorStore.disableWithCode(session.user.id, body.code, askerOf(session)));
      });
      if (refused) return refused;
      console.log(`[auth] two-factor sign-in turned off for ${session.user.username}`);
      return { ok: true };
    }, { body: t.Object({ password: passwordField, code: codeField }) })

    .post("/recovery-codes", async ({ session, body, set }) => {
      const who = await reauthenticate(session.user, session.sid, body.password);
      if (!who.ok) {
        if (who.retryAfterS) set.headers["retry-after"] = String(who.retryAfterS);
        return status(who.status, { error: who.error, passwordRequired: true });
      }
      const recoveryCodes = newRecoveryCodes();
      const refused = withCode(session.user.id, set,
        () => TwoFactorStore.replaceRecoveryCodesWithCode(session.user.id, body.code, recoveryCodes, askerOf(session)));
      if (refused) return refused;
      return { recoveryCodes };
    }, { body: t.Object({ password: passwordField, code: codeField }) });
}
