import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { TEST_JWT, loginAs } from "./helpers";

/**
 * POST /api/files/mkdir. Plain, it makes any missing parents and succeeds on a folder already
 * there. With `exclusive` (Wrap in new folder…) it makes one new folder or refuses: a folder of
 * that name made meanwhile must not be taken over and filled with the wrapped entries.
 */

const app = createApp(TEST_JWT);
let cookie: string;
let root: string;

function mkdir(body: object) {
  return app.handle(new Request("http://localhost/api/files/mkdir", {
    method: "POST", body: JSON.stringify(body), headers: { cookie, "content-type": "application/json" },
  }));
}

beforeAll(async () => {
  cookie = await loginAs();
  root = mkdtempSync(join(tmpdir(), "anpan-mkdir-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("mkdir", () => {
  test("exclusive makes a new folder", async () => {
    expect((await mkdir({ path: join(root, "fresh"), exclusive: true })).status).toBe(200);
    expect(existsSync(join(root, "fresh"))).toBe(true);
  });

  test("exclusive refuses a name already there, folder or file, and leaves it as it was", async () => {
    mkdirSync(join(root, "taken"));
    await Bun.write(join(root, "taken", "keep.txt"), "x");
    const res = await mkdir({ path: join(root, "taken"), exclusive: true });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe('"taken" already exists');
    expect(readdirSync(join(root, "taken"))).toEqual(["keep.txt"]);
    await Bun.write(join(root, "file"), "f");
    expect((await mkdir({ path: join(root, "file"), exclusive: true })).status).toBe(409);
  });

  test("exclusive does not make missing parents", async () => {
    expect((await mkdir({ path: join(root, "no", "such"), exclusive: true })).status).toBe(404);
    expect(existsSync(join(root, "no"))).toBe(false);
  });

  test("plain mkdir still makes parents and succeeds on a folder already there", async () => {
    expect((await mkdir({ path: join(root, "p", "q") })).status).toBe(200);
    expect((await mkdir({ path: join(root, "p", "q") })).status).toBe(200);
  });
});
