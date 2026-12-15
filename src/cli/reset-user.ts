import { MigrationManager } from "../db/migration-manager";
import { db } from "../db/index";
import { apiKeys, oidcLinks, passkeys, recoveryCodes, sessions, users } from "../db/schema";
import { AuthSettings } from "../lib/auth-settings";
import { removeAllAvatars } from "../lib/avatar";

/** Wipe the users table so a new admin can be created on next start. */
export async function runResetUser(): Promise<never> {
  await MigrationManager.init({ autoMigrate: true });
  // Everything of the users' first and by hand: this database runs without `PRAGMA
  // foreign_keys`, so the schema's ON DELETE CASCADE would not remove them. Linked identities
  // and passkeys left behind would sign in as whoever is created next with the same id.
  await db.delete(apiKeys);
  await db.delete(oidcLinks);
  await db.delete(passkeys);
  await db.delete(recoveryCodes);
  await db.delete(sessions);
  await db.delete(users);
  // A server that requires two-factor sign-in would refuse to let the new admin turn it off
  // until it is on; start that over too. The rest of the sign-in settings stay: they are the
  // server's, not the old account's, and the password on the local network always works.
  const settings = AuthSettings.get();
  if (settings.requireTwoFactor) AuthSettings.save({ ...settings, requireTwoFactor: false });
  // The only place users are deleted, so the only place their avatar files must go too.
  await removeAllAvatars();
  console.log("✅ Users table wiped. Restart to create a new admin.");
  process.exit(0);
}
