import { MigrationManager } from "../db/migration-manager";
import { db } from "../db/index";
import { apiKeys, oidcLinks, users } from "../db/schema";
import { AuthSettings } from "../lib/auth-settings";
import { removeAllAvatars } from "../lib/avatar";
import { MusicPlaylistStore } from "../stores/music-playlist-store";

/** Wipe the users table so a new admin can be created on next start. */
export async function runResetUser(): Promise<never> {
  await MigrationManager.init({ autoMigrate: true });
  // Keys and linked identities first and by hand: this database runs without `PRAGMA
  // foreign_keys`, so the schema's ON DELETE CASCADE would not remove them, and they would
  // sit there unusable.
  // One transaction with the users themselves: stopped half way, a reset that had already
  // removed the playlists would leave accounts that still exist without them.
  db.transaction(tx => {
    tx.delete(apiKeys).run();
    tx.delete(oidcLinks).run();
    MusicPlaylistStore.deleteAll(tx);
    tx.delete(users).run();
  });
  // The new admin starts without two-factor sign-in, so a requirement for it described an
  // account that is gone; it is cleared. The other sign-in settings are the server's and stay:
  // setup works from the local network whatever they say.
  const settings = AuthSettings.get();
  if (settings.requireTwoFactor) AuthSettings.save({ ...settings, requireTwoFactor: false });
  // The only place users are deleted, so the only place their avatar files must go too.
  await removeAllAvatars();
  console.log("✅ Users table wiped. Restart to create a new admin.");
  // Kept rather than opened up: through the proxy, setup would go to whoever got there first.
  if (AuthSettings.get().passwordScope === "local") {
    console.log("   Password sign-in is limited to the local network, and so is setup: open anpan-os by its\n"
      + "   IP address, localhost or a .local name from this network (not through a reverse proxy or a\n"
      + "   domain name) to create the admin.");
  }
  process.exit(0);
}
