/**
 * Bun test preload — runs in each worker before test files are loaded.
 * Sets RUNTIME_CONFIG_DIR to an isolated temp directory so tests use
 * a separate SQLite database instead of the dev database.
 */
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";

const TEST_DIR = "./configs/anpan-test";
mkdirSync(TEST_DIR, { recursive: true });
// Tests delete freely under this folder. A link here would aim that at whatever it points
// to (a real runtime dir, say), so refuse one before anything opens or deletes in it.
if (lstatSync(TEST_DIR).isSymbolicLink()) {
  throw new Error(`${TEST_DIR} is a symbolic link; tests need a real folder there`);
}

// Must be set before any src/ module is imported so db/index.ts picks it up.
process.env.RUNTIME_CONFIG_DIR = TEST_DIR;

// Run migrations against the test DB (idempotent — safe to call multiple times).
const sqlite = new Database(join(TEST_DIR, "storage.db"));
try { await migrate(drizzle(sqlite), { migrationsFolder: "./drizzle" }); } catch { /* ignore */ }
sqlite.close();

// Jobs run `docker compose` through processRunner. A test that reaches it without stubbing
// it would deploy real containers on a machine with Docker (the old install-route tests did
// exactly that), so the default here refuses. Tests that exercise jobs replace run/capture
// with spyOn, and mockRestore puts this refusal back.
const { processRunner } = await import("../src/lib/jobs");
const refuse = (argv: string[]): never => {
  throw new Error(`Test tried to run "${argv.join(" ")}": stub processRunner in the test`);
};
processRunner.run = async (argv) => refuse(argv);
processRunner.capture = async (argv) => refuse(argv);

// The same for the terminal: no test may reach the machine's login program. A test that
// needs a terminal replaces spawn with a fake.
const { loginProgram } = await import("../src/lib/terminals");
loginProgram.spawn = () => refuse(["login"]);

// Nor may one restart the installed anpan-os.
const { selfRestart } = await import("../src/lib/self-restart");
selfRestart.spawn = argv => refuse(argv);
