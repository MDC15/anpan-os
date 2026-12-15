import { and, eq } from "drizzle-orm";
import { db } from "../db/index";
import { oidcLinks } from "../db/schema";
import type { OidcLink } from "../db/schema";

/** What linking an identity came to. */
export type LinkOutcome = "linked" | "relinked" | "taken";

/**
 * Identities at an OpenID Connect provider (such as Pocket ID) linked to a user, one row each.
 *
 * Sign-in with the provider finds the user here by the token's issuer and subject, and
 * nowhere else: an email or username claim is never matched to an account, so whoever
 * controls a provider account can only ever reach what that exact account was linked to.
 */
export class OidcLinkStore {
  /** The user's links, oldest first. */
  static list(userId: number): OidcLink[] {
    return db.select().from(oidcLinks).where(eq(oidcLinks.userId, userId)).orderBy(oidcLinks.id).all();
  }

  /** The link for this identity, whoever's it is. */
  static find(issuer: string, subject: string): OidcLink | null {
    return db.select().from(oidcLinks)
      .where(and(eq(oidcLinks.issuer, issuer), eq(oidcLinks.subject, subject))).get() ?? null;
  }

  /** How many of the user's links are at `issuer`. */
  static countAt(userId: number, issuer: string): number {
    return db.select({ id: oidcLinks.id }).from(oidcLinks)
      .where(and(eq(oidcLinks.userId, userId), eq(oidcLinks.issuer, issuer))).all().length;
  }

  /**
   * Link an identity to `userId`. Linked to this user already, its label is brought up to
   * date ("relinked"); linked to someone else, it is left alone ("taken"). One synchronous
   * transaction, so two links of one identity at once cannot both insert.
   */
  static link(userId: number, issuer: string, subject: string, label: string | null): LinkOutcome {
    return db.transaction(tx => {
      const existing = tx.select().from(oidcLinks)
        .where(and(eq(oidcLinks.issuer, issuer), eq(oidcLinks.subject, subject))).get();
      if (existing && existing.userId !== userId) return "taken";
      if (existing) {
        tx.update(oidcLinks).set({ label }).where(eq(oidcLinks.id, existing.id)).run();
        return "relinked";
      }
      tx.insert(oidcLinks).values({ userId, issuer, subject, label }).run();
      return "linked";
    });
  }

  /** Record a sign-in with this link. */
  static touch(id: number, at: Date = new Date()): void {
    db.update(oidcLinks).set({ lastUsedAt: at }).where(eq(oidcLinks.id, id)).run();
  }

  /** The user's link `id`, or null when it is not theirs. */
  static findOwn(id: number, userId: number): OidcLink | null {
    return db.select().from(oidcLinks).where(and(eq(oidcLinks.id, id), eq(oidcLinks.userId, userId))).get() ?? null;
  }

  /** Remove the user's link `id`. False when it is not theirs. */
  static unlink(id: number, userId: number): boolean {
    return db.delete(oidcLinks).where(and(eq(oidcLinks.id, id), eq(oidcLinks.userId, userId)))
      .returning({ id: oidcLinks.id }).all().length > 0;
  }
}
