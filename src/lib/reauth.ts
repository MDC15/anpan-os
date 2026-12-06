import { SessionStore } from "../stores/session-store";
import { UserStore } from "../stores/user-store";
import type { User } from "../db/schema";
import { LoginThrottle } from "./login-throttle";

/**
 * Asking again who is at the browser before something that adds a way in or removes a
 * safeguard: a new passkey, turning two-factor sign-in on or off, new recovery codes.
 *
 * A session alone is not enough for those. A stolen one could otherwise register its own
 * passkey and sign in for good, past the authenticator app. The current password is, and so
 * is a session that began moments ago: whoever has it has just signed in, password, code
 * and all, and asking again straight away would only be in the way.
 */

/** How long after signing in no password is asked for. */
export const FRESH_SESSION_MS = 10 * 60_000;

/**
 * Wrong passwords, per session. Keyed on the session for the reason the password-change
 * form is: keyed on the user, a thief's guesses would also hold up the owner.
 */
const throttle = new LoginThrottle();

/**
 * 403, not 401: a 401 says the session has ended, and this one has not.
 */
export type Reauth = { ok: true } | { ok: false; status: 403 | 429; error: string; retryAfterS?: number };

/** Whether the person behind session `sid` of `user` has shown they are who they say. */
export async function reauthenticate(user: User, sid: string, password: string | undefined, now: number = Date.now()): Promise<Reauth> {
  if (!password) {
    const started = await SessionStore.startedAt(sid);
    // Not from the future either: a clock set back would make any session look new.
    const age = started ? now - started.getTime() : -1;
    if (age >= 0 && age <= FRESH_SESSION_MS) return { ok: true };
    return { ok: false, status: 403, error: "Enter your password to continue" };
  }
  const key = `reauth|${sid}`;
  const wait = throttle.acquire(key);
  if (wait > 0) {
    const seconds = Math.ceil(wait / 1000);
    return { ok: false, status: 429, error: `Too many failed attempts — try again in ${seconds} s`, retryAfterS: seconds };
  }
  try {
    if (!(await UserStore.verifyPassword(user, password))) {
      throttle.recordFailure(key);
      return { ok: false, status: 403, error: "Password is incorrect" };
    }
    throttle.recordSuccess(key);
    return { ok: true };
  } finally {
    throttle.release(key);
  }
}
