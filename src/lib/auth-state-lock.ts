import { KeyedLock } from "./keyed-lock";

/**
 * One lock for every change to how the account can sign in that is checked against the rest:
 * saving the authentication settings, turning two-factor sign-in off, removing a passkey,
 * unlinking an identity.
 *
 * Each of those reads the current state (the settings, the passkeys, the links, whether
 * two-factor sign-in is on), decides that its change keeps a rule — no lockout from where the
 * person is; two-factor required means it stays on — and writes. The reads are awaited, so
 * without the lock another of these changes can land in between, and two that are each fine
 * alone (removing the last passkey and the last linked identity; requiring two-factor while it
 * is turned off) together break the rule. Under the lock, the check and the write of each run
 * with none of the others in between, and the second one sees the first one's result.
 *
 * One key for the whole server: the settings are server-wide, and these changes are rare.
 */
const lock = new KeyedLock();

/** Run `fn`, a check and the change it allows, with no other sign-in change in between. */
export function withAuthStateLock<T>(fn: () => Promise<T>): Promise<T> {
  return lock.run("auth-state", fn);
}
