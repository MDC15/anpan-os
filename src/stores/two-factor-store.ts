import { and, count, eq, gte, isNull, lt, or } from "drizzle-orm";
import { db } from "../db/index";
import { recoveryCodes, sessions, users } from "../db/schema";
import { hashRecoveryCode, matchTotp } from "../lib/totp";
import { SessionStore } from "./session-store";

/**
 * Who asks for a change: the browser session, and the user's password version when it was
 * checked. A change is made only while both still hold, checked in the same transaction as the
 * write: a password change meanwhile ends the session and bumps the version, and must win.
 */
export interface Asker { sid: string; tokenVersion: number }

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function stillValid(tx: Tx, userId: number, asker: Asker | undefined): boolean {
  if (!asker) return true;
  const user = tx.select({ v: users.tokenVersion }).from(users).where(eq(users.id, userId)).get();
  const session = tx.select({ id: sessions.id }).from(sessions)
    // Not past its lifetime either: one that ran out while the password was being checked.
    .where(and(eq(sessions.id, asker.sid), eq(sessions.userId, userId), gte(sessions.createdAt, SessionStore.cutoff()))).get();
  return !!user && (user.v ?? 0) === asker.tokenVersion && !!session;
}

/** Two-factor sign-in for a user: the authenticator app's secret, and the recovery codes. */
export class TwoFactorStore {
  static async status(userId: number): Promise<{ enabled: boolean; recoveryCodesLeft: number }> {
    const user = db.select({ secret: users.totpSecret }).from(users).where(eq(users.id, userId)).get();
    const left = db.select({ n: count() }).from(recoveryCodes)
      .where(and(eq(recoveryCodes.userId, userId), isNull(recoveryCodes.usedAt))).get();
    return { enabled: !!user?.secret, recoveryCodesLeft: user?.secret ? (left?.n ?? 0) : 0 };
  }

  static async isEnabled(userId: number): Promise<boolean> {
    return (await this.status(userId)).enabled;
  }

  /**
   * Turn it on with `secret`, the step of the code that proved it was set up, and a new set
   * of recovery codes, which replace any earlier ones. One transaction: a failure leaves it off.
   * False when it was turned on meanwhile, from another tab: that one's secret stays.
   */
  static enable(userId: number, secret: string, step: number, codes: string[], asker?: Asker): boolean {
    return db.transaction(tx => {
      if (!stillValid(tx, userId, asker)) return false;
      const set = tx.update(users).set({ totpSecret: secret, totpLastStep: step })
        .where(and(eq(users.id, userId), isNull(users.totpSecret))).returning({ id: users.id }).all();
      if (set.length === 0) return false;
      tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId)).run();
      for (const code of codes) tx.insert(recoveryCodes).values({ userId, codeHash: hashRecoveryCode(code) }).run();
      return true;
    });
  }

  /** Turn it off. False when `asker` no longer holds; see {@link Asker}. */
  static disable(userId: number, asker?: Asker): boolean {
    return db.transaction(tx => {
      if (!stillValid(tx, userId, asker)) return false;
      tx.update(users).set({ totpSecret: null, totpLastStep: null }).where(eq(users.id, userId)).run();
      tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId)).run();
      return true;
    });
  }

  /** Replace the recovery codes, all unused ones included. False when `asker` no longer holds. */
  static replaceRecoveryCodes(userId: number, codes: string[], asker?: Asker): boolean {
    return db.transaction(tx => {
      if (!stillValid(tx, userId, asker)) return false;
      tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId)).run();
      for (const code of codes) tx.insert(recoveryCodes).values({ userId, codeHash: hashRecoveryCode(code) }).run();
      return true;
    });
  }

  /**
   * Check a code from the app, or a recovery code, and use it up. False when it is wrong,
   * already used, or two-factor sign-in is off.
   *
   * Synchronous, like bun:sqlite: two requests with the same code cannot both pass between
   * the check and the write.
   */
  static verify(userId: number, code: string, nowMs: number = Date.now()): boolean {
    return db.transaction(tx => consume(tx, userId, code, nowMs));
  }

  /**
   * Turn it off with a code, in one transaction: the code is used up only if it is turned off.
   * A failure part-way leaves both as they were, so a last recovery code is not lost to it.
   */
  static disableWithCode(userId: number, code: string, asker: Asker, nowMs: number = Date.now()): Outcome {
    return db.transaction(tx => {
      if (!stillValid(tx, userId, asker)) return "signed-out";
      if (!consume(tx, userId, code, nowMs)) return "wrong";
      tx.update(users).set({ totpSecret: null, totpLastStep: null }).where(eq(users.id, userId)).run();
      tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId)).run();
      return "done";
    });
  }

  /** New recovery codes for a code, in one transaction, as {@link disableWithCode}. */
  static replaceRecoveryCodesWithCode(userId: number, code: string, codes: string[], asker: Asker, nowMs: number = Date.now()): Outcome {
    return db.transaction(tx => {
      if (!stillValid(tx, userId, asker)) return "signed-out";
      if (!consume(tx, userId, code, nowMs)) return "wrong";
      tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId)).run();
      for (const c of codes) tx.insert(recoveryCodes).values({ userId, codeHash: hashRecoveryCode(c) }).run();
      return "done";
    });
  }
}

/** How a change made with a code went. */
export type Outcome = "done" | "wrong" | "signed-out";

/** Use up a code, inside the caller's transaction; see {@link TwoFactorStore.verify}. */
function consume(tx: Tx, userId: number, code: string, nowMs: number): boolean {
  const user = tx.select({ secret: users.totpSecret, last: users.totpLastStep }).from(users).where(eq(users.id, userId)).get();
  if (!user?.secret) return false;
  const digits = code.replace(/\s/g, "");
  // Exactly six digits is a code from the app; anything else is tried as a recovery code,
  // which could, rarely, be made of digits alone.
  if (/^\d{6}$/.test(digits)) {
    const step = matchTotp(user.secret, digits, nowMs, user.last);
    if (step === null) return false;
    // Taken only if no later or equal step was taken since it was read: one write that checks.
    const taken = tx.update(users).set({ totpLastStep: step })
      .where(and(eq(users.id, userId), or(isNull(users.totpLastStep), lt(users.totpLastStep, step))))
      .returning({ id: users.id }).all();
    return taken.length > 0;
  }
  const used = tx.update(recoveryCodes).set({ usedAt: new Date(nowMs) })
    .where(and(eq(recoveryCodes.userId, userId), eq(recoveryCodes.codeHash, hashRecoveryCode(code)), isNull(recoveryCodes.usedAt)))
    .returning({ id: recoveryCodes.id }).all();
  return used.length > 0;
}
