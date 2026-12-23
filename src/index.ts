import { ensureToolPath } from "./lib/platform";
import { config } from "./config";
import { MigrationManager } from "./db/migration-manager";
import { SettingsStore } from "./stores/settings-store";
import { AppRepoStore }  from "./stores/app-repo-store";
import { Appearance } from "./lib/appearance";
import { createApp } from "./app";
import { appPlugin } from "./plugins/routeApp";
import { parseCli, printHelp } from "./cli-parser";
import { runFileWorker } from "./lib/file-worker/serve";

// launchd gives a macOS agent a minimal PATH with neither Homebrew nor Docker on it.
// Repair it before anything shells out — including --doctor, whose whole job is to
// report what is installed.
ensureToolPath();

// --- CLI dispatch ---
const cli = parseCli();
switch (cli.type) {
  case "version":
    console.log(`anpan-os v${process.env.APP_VERSION ?? "dev"}`);
    process.exit(0);
    break;
  case "help":
    printHelp();
    process.exit(0);
    break;
  case "doctor": {
    const { runDoctor } = await import("./cli/doctor");
    await runDoctor(); // exits internally
    break;
  }
  case "compose-doctor": {
    await config.load(); // needed for config.composeFolder
    const { runComposeDoctor } = await import("./cli/compose-doctor");
    await runComposeDoctor(cli.all); // exits internally
    break;
  }
  case "compose-repair": {
    await config.load(); // needed for config.composeFolder
    const { runComposeRepair } = await import("./cli/compose-doctor");
    await runComposeRepair(cli.stacks, cli.all); // exits internally
    break;
  }
  case "reset-user": {
    const { runResetUser } = await import("./cli/reset-user");
    await runResetUser(); // exits internally
    break;
  }
  case "upgrade": {
    const { runUpgrade } = await import("./cli/upgrade");
    await runUpgrade(cli.checkOnly); // exits internally
    break;
  }
  case "file-worker":
    // Before config.load(): the worker reads no settings, and as an ordinary user it could
    // not read root's. Statically imported, like everything this file starts.
    await runFileWorker(); // exits internally
    break;
  case "invalid":
    console.error(`Error: ${cli.message}\n`);
    console.error("Run 'anpan-os --help' for the list of commands.");
    process.exit(1);
    break;
  // "serve" falls through to server startup below
}

// --- Server startup ---
await config.load();
await MigrationManager.init({ autoMigrate: true });
await AppRepoStore.seedDefaults();
// A restored backup brings the wallpaper's record but not its file: drop files the record does not name.
await Appearance.sweep();

const jwtSecret =
  (config.auth.jwt_secret?.trim().length ?? 0) > 0
    ? config.auth.jwt_secret!
    : await SettingsStore.getOrCreateJwtSecret();

const app = createApp(jwtSecret)
  .use(appPlugin)
  .listen({
    hostname: config.hostname,
    port: config.port,
    tls: config.tlsEnabled
      ? { cert: Bun.file(config.tlsCert), key: Bun.file(config.tlsKey) }
      : undefined,
    // In production keep development:false — Bun's dev-server client injects a
    // WebSocket that triggers location.reload() on any file-watcher event,
    // including SQLite WAL writes, which closes open dialogs unexpectedly.
    // In dev mode (NODE_ENV=development) enable it so React uses the full
    // non-minified build with proper error messages.
    // Also HTTP/2 when asked for and TLS is on; see config.http2.
    http2: config.http2,
    development: process.env.NODE_ENV === "development"
      ? { hmr: false, console: true }
      : false,
  });

const protocol = config.tlsEnabled ? "https" : "http";
console.log(
  `anpan-os running at ${protocol}://${config.hostname}:${app.server?.port}${config.http2 ? " (HTTP/2 and HTTP/1.1)" : ""}`,
);
if (config.http2WithoutTls) {
  console.warn("⚠️  http2 = true is ignored: browsers use HTTP/2 only over TLS, and tls_cert / tls_key are not set");
}
