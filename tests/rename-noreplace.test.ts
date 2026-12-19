import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renameNoReplace } from "../src/lib/rename-noreplace";

/**
 * renameat2(RENAME_NOREPLACE) through bun:ffi. Where it is not available (not Linux, or a
 * filesystem without the flag) the answer is "unsupported" and these tests check only that.
 */
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "anpan-rename-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("renameNoReplace", () => {
  test("renames onto a free name, and refuses an existing one, even an empty folder", async () => {
    await Bun.write(join(dir, "a"), "a");
    mkdirSync(join(dir, "taken"));
    const taken = statSync(join(dir, "taken")).ino;

    const first = renameNoReplace(join(dir, "a"), join(dir, "taken"));
    if (first === "unsupported") return;   // covered by the Linux test below
    expect(first).toBe("exists");
    expect(statSync(join(dir, "taken")).ino).toBe(taken);
    expect(renameNoReplace(join(dir, "a"), join(dir, "b"))).toBe("renamed");
    expect(readdirSync(dir).sort()).toEqual(["b", "taken"]);
  });

  test("is available on Linux", () => {
    if (process.platform !== "linux") return;
    mkdirSync(join(dir, "x"));
    expect(renameNoReplace(join(dir, "x"), join(dir, "y"))).toBe("renamed");
  });
});
