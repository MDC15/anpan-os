import { and, eq, gte, lt } from "drizzle-orm";
import { db } from "../db/index";
import { sessions, users } from "../db/schema";

/**
 * Who asks for a change: the browser session, and the user's password version when it was
 * checked. A change is made only while both still hold, checked synchronously with the write:
 * a password change meanwhile ends the session and bumps the version, and must win.
 */
export interface Asker { sid: string; tokenVersion: number }

/** The database or a transaction on it: whatever the caller writes with. */
type Reader = Pick<typeof db, "select">;

/** How long a session lasts — the same lifetime as the JWT and cookie that carry it. */
export const SESSION_MAX_AGE_S = 7 * 24 * 60 * 60;

/**
 * Signed-in browsers, one row each.
 *
 * A session is live while its row exists and is younger than {@link SESSION_MAX_AGE_S}.
 * Logging out deletes the row, which is what makes a logout reach a token that was copied
 * before it: the JWT still verifies, but the session it names is gone.
 */
export class SessionStore {
  /**
   * Record a new session for `userId` and return its id.
   *
   * Expired rows are pruned here rather than on a timer: logins are infrequent, and this
   * keeps the table bounded by roughly one row per device per week.
   */
  static async create(userId: number): Promise<string> {
    await db.delete(sessions).where(lt(sessions.createdAt, SessionStore.cutoff()));
    const id = crypto.randomUUID();
    await db.insert(sessions).values({ id, userId });
    return id;
  }

  /** Whether `sid` is a live session belonging to `userId`. */
  static async isActive(sid: string, userId: number): Promise<boolean> {
    const rows = await db.select({ createdAt: sessions.createdAt }).from(sessions)
      .where(and(eq(sessions.id, sid), eq(sessions.userId, userId))).limit(1);
    const row = rows[0];
    return !!row && row.createdAt >= SessionStore.cutoff();
  }

  /** When `sid` began, or null for a session that is not there. */
  static async startedAt(sid: string): Promise<Date | null> {
    const rows = await db.select({ createdAt: sessions.createdAt }).from(sessions).where(eq(sessions.id, sid)).limit(1);
    return rows[0]?.createdAt ?? null;
  }

  /** End one session — this device's logout. Unknown ids are ignored. */
  static async revoke(sid: string): Promise<void> {
    await db.delete(sessions).where(eq(sessions.id, sid));
  }

  /** End every session of `userId` — used when the password changes. */
  static async revokeAllFor(userId: number): Promise<void> {
    await db.delete(sessions).where(eq(sessions.userId, userId));
  }

  /**
   * Whether `asker` still holds for `userId`: its session is there and not past its lifetime,
   * and the password version is the one it was checked at. Synchronous, so a caller can make
   * it and its write with nothing in between; pass the transaction to make it part of one.
   */
  static holds(userId: number, asker: Asker, reader: Reader = db): boolean {
    const user = reader.select({ v: users.tokenVersion }).from(users).where(eq(users.id, userId)).get();
    const session = reader.select({ id: sessions.id }).from(sessions)
      // Not past its lifetime either: one that ran out while the password was being checked.
      .where(and(eq(sessions.id, asker.sid), eq(sessions.userId, userId), gte(sessions.createdAt, SessionStore.cutoff()))).get();
    return !!user && (user.v ?? 0) === asker.tokenVersion && !!session;
  }

  /** Sessions created before this moment have expired. */
  static cutoff(): Date {
    return new Date(Date.now() - SESSION_MAX_AGE_S * 1000);
  }
}
