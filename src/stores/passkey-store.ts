import { eq, and } from "drizzle-orm";
import { db } from "../db/index";
import { passkeys } from "../db/schema";
import type { Passkey } from "../db/schema";

export class PasskeyStore {
  static async findByCredentialId(credentialId: string): Promise<Passkey | null> {
    const result = await db.select().from(passkeys).where(eq(passkeys.credentialId, credentialId)).limit(1);
    return result[0] ?? null;
  }

  static async findByUserId(userId: number): Promise<Passkey[]> {
    return db.select().from(passkeys).where(eq(passkeys.userId, userId));
  }

  static async findById(id: number, userId: number): Promise<Passkey | null> {
    const result = await db.select().from(passkeys)
      .where(and(eq(passkeys.id, id), eq(passkeys.userId, userId)))
      .limit(1);
    return result[0] ?? null;
  }

  static async create(data: {
    userId:       number;
    credentialId: string;
    publicKey:    string;
    counter:      number;
    rpId:         string;
    deviceName?:  string;
  }): Promise<Passkey> {
    const result = await db.insert(passkeys).values(data).returning();
    const pk = result[0];
    if (!pk) throw new Error("Failed to create passkey");
    return pk;
  }

  /** Update counter and last-used timestamp after successful authentication. */
  static async updateCounter(id: number, counter: number): Promise<void> {
    const result = await db.update(passkeys)
      .set({ counter, lastUsedAt: new Date() })
      .where(eq(passkeys.id, id))
      .returning({ id: passkeys.id });
    if (result.length === 0) throw new Error(`Passkey ${id} not found — cannot update counter`);
  }

  /** Give a passkey a name to know it by. False when it is not the user's. */
  static async rename(id: number, userId: number, deviceName: string): Promise<boolean> {
    const result = await db.update(passkeys).set({ deviceName })
      .where(and(eq(passkeys.id, id), eq(passkeys.userId, userId)))
      .returning({ id: passkeys.id });
    return result.length > 0;
  }

  /**
   * Delete a passkey unless it is the user's last. One synchronous transaction, so two removals
   * at once cannot each see the other's passkey still there and take both.
   */
  /**
   * Remove passkey `id`, unless it is the user's last, or the last that works at `hereRpId`:
   * the address in use. Null when that is not known: then no address loses its last one.
   */
  static deleteUnlessLast(id: number, userId: number, hereRpId: string | null): "deleted" | "last" | "last-here" | "missing" {
    return db.transaction(tx => {
      const mine = tx.select({ id: passkeys.id, rpId: passkeys.rpId }).from(passkeys).where(eq(passkeys.userId, userId)).all();
      const target = mine.find(p => p.id === id);
      if (!target) return "missing";
      if (mine.length <= 1) return "last";
      // A passkey works only at its own address: the last one for the address in use is the
      // last way in there, even with others left for other addresses.
      const here = hereRpId ?? target.rpId;
      if (target.rpId === here && mine.filter(p => p.rpId === here).length <= 1) return "last-here";
      tx.delete(passkeys).where(and(eq(passkeys.id, id), eq(passkeys.userId, userId))).run();
      return "deleted";
    });
  }

  static async delete(id: number, userId: number): Promise<boolean> {
    const result = await db.delete(passkeys)
      .where(and(eq(passkeys.id, id), eq(passkeys.userId, userId)))
      .returning();
    return result.length > 0;
  }
}
