import { LoginThrottle } from "./login-throttle";

/**
 * The step between a right password and the code, for an account with two-factor sign-in.
 *
 * The password check hands back a ticket instead of a session. The ticket is random, short
 * lived, names the user and takes a few codes at most; the code is then checked against it.
 * Wrong codes also count per account, across tickets, and slow down hard: a 6-digit code
 * has a million values, and each new ticket costs only the password, which whoever is
 * guessing here already has.
 */

const TICKET_MS = 5 * 60_000;
const TICKET_TRIES = 5;

/** `tokenVersion`: the user's when the password was checked. A password change since voids it. */
/**
 * `verified`: its code was right, so a retry after a failed session write needs no second code.
 * `claimed`: a session is being made for it, so a second one is not.
 */
interface Ticket { userId: number; tokenVersion: number; expiresAt: number; tries: number; verified: boolean; claimed: boolean }

export class TwoFactorSignIns {
  private readonly tickets = new Map<string, Ticket>();
  /** 5 wrong codes free, then 1 s doubling to 15 min between tries, per account. */
  readonly throttle: LoginThrottle;

  constructor(private readonly now: () => number = Date.now) {
    this.throttle = new LoginThrottle({ maxDelayMs: 15 * 60_000, forgetAfterMs: 24 * 60 * 60_000, now });
  }

  /** A ticket for `userId`, whose password was right, at password version `tokenVersion`. */
  start(userId: number, tokenVersion: number): string {
    this.prune();
    const ticket = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    this.tickets.set(ticket, { userId, tokenVersion, expiresAt: this.now() + TICKET_MS, tries: 0, verified: false, claimed: false });
    return ticket;
  }

  /**
   * Whom a ticket is for; null when it is not good. Looking does not use up a try: a request
   * the account throttle turns away never gets to check a code. A verified ticket is good
   * whatever its tries, until it expires or is claimed.
   */
  use(ticket: string): { userId: number; tokenVersion: number; verified: boolean } | null {
    const entry = this.tickets.get(ticket);
    if (!entry || entry.expiresAt < this.now() || entry.claimed) return null;
    if (!entry.verified && entry.tries >= TICKET_TRIES) return null;
    return { userId: entry.userId, tokenVersion: entry.tokenVersion, verified: entry.verified };
  }

  /** One of the ticket's tries, taken just before a code is checked; false when none are left. */
  spendTry(ticket: string): boolean {
    const entry = this.tickets.get(ticket);
    if (!entry || entry.tries >= TICKET_TRIES) return false;
    entry.tries++;
    return true;
  }

  /** Its code was right. */
  verified(ticket: string): void {
    const entry = this.tickets.get(ticket);
    if (entry) entry.verified = true;
  }

  /** Making the session failed: the ticket, verified, can be tried again without a new code. */
  unclaim(ticket: string): void {
    const entry = this.tickets.get(ticket);
    if (entry) entry.claimed = false;
  }

  /**
   * The code was right: the ticket's one session. True for the first claim only, so two right
   * codes sent at once on one ticket make one session, not two.
   */
  claim(ticket: string): boolean {
    const entry = this.tickets.get(ticket);
    if (!entry || entry.claimed) return false;
    entry.claimed = true;
    return true;
  }

  /** The ticket can do nothing more. */
  finish(ticket: string): void {
    this.tickets.delete(ticket);
  }

  private prune(): void {
    const now = this.now();
    for (const [key, entry] of this.tickets) if (entry.expiresAt < now) this.tickets.delete(key);
  }
}

export const twoFactorSignIns = new TwoFactorSignIns();
