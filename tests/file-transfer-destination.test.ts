import { test, expect, describe, beforeAll, afterAll, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { TEST_JWT, loginAs } from "./helpers";

/**
 * Copy, move and paste put their sources inside a destination folder. Given a path that is
 * not a folder, cp, mv and rsync instead take it as the source's new name, replacing a file
 * there; a stale picker or a folder replaced by a file would then rename or overwrite. The
 * routes check, when they run, that the destination exists and is a folder.
 */

const app = createApp(TEST_JWT);
let cookie: string;
let root: string;
let n = 0;

/** POST a copy or move and read its whole SSE answer as text. */
async function transfer(op: "copy" | "move", sources: string[], destination: string) {
  const res = await app.handle(new Request(`http://localhost/api/files/${op}`, {
    method:  "POST",
    body:    JSON.stringify({ sources, destination }),
    headers: { cookie, "content-type": "application/json" },
  }));
  return { status: res.status, text: await res.text() };
}

/** A fresh folder with a source file "a.txt" and whatever else is named. */
async function scene() {
  const dir = join(root, `t${n++}`);
  mkdirSync(dir);
  await Bun.write(join(dir, "a.txt"), "source");
  return dir;
}

beforeAll(async () => {
  cookie = await loginAs();
  root = mkdtempSync(join(tmpdir(), "anpan-transfer-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the destination of a copy or a move", () => {
  for (const op of ["copy", "move"] as const) {
    test(`${op}: a file as the destination is refused, and neither file changes`, async () => {
      const dir = await scene();
      await Bun.write(join(dir, "target"), "keep me");
      const res = await transfer(op, [join(dir, "a.txt")], join(dir, "target"));
      expect(res.status).toBe(409);
      expect(res.text).toContain("not a folder");
      expect(res.text).not.toContain('"ok":true');
      expect(await Bun.file(join(dir, "target")).text()).toBe("keep me");
      expect(await Bun.file(join(dir, "a.txt")).text()).toBe("source");
    });

    test(`${op}: a destination that does not exist is refused, and nothing is made there`, async () => {
      const dir = await scene();
      const res = await transfer(op, [join(dir, "a.txt")], join(dir, "gone"));
      expect(res.status).toBe(409);
      expect(res.text).toContain("no longer exists");
      expect(existsSync(join(dir, "gone"))).toBe(false);
      expect(existsSync(join(dir, "a.txt"))).toBe(true);
    });
  }

  test("a folder as the destination still takes the source inside it", async () => {
    const dir = await scene();
    mkdirSync(join(dir, "into"));
    const res = await transfer("copy", [join(dir, "a.txt")], join(dir, "into"));
    expect(res.status).toBe(200);
    expect(res.text).toContain('"ok":true');
    expect(readdirSync(join(dir, "into"))).toEqual(["a.txt"]);
  });
});

describe("the stream's last word", () => {
  test("a missing source is an error that does not stop the rest, and `end` comes last", async () => {
    const dir = await scene();
    mkdirSync(join(dir, "into"));
    const res = await transfer("copy", [join(dir, "missing.txt"), join(dir, "a.txt")], join(dir, "into"));
    const events = res.text.split("\n").filter(l => l.startsWith("data: ")).map(l => JSON.parse(l.slice(6)) as Record<string, unknown>);
    expect(events[0]?.error).toContain("Source no longer exists");
    expect(events.at(-1)).toEqual({ end: true });
    expect(events.some(e => e.ok)).toBe(false);
    expect(readdirSync(join(dir, "into"))).toEqual(["a.txt"]);
  });

  for (const op of ["copy", "move"] as const) {
    test(`${op}: a source outside the files root is refused with end as the last word, not left open`, async () => {
      const dir = await scene();
      mkdirSync(join(dir, "inside"));
      const spy = spyOn(config, "filesRoot", "get").mockReturnValue(join(dir, "inside"));
      try {
        const res = await transfer(op, [join(dir, "a.txt")], join(dir, "inside"));
        const events = res.text.split("\n").filter(l => l.startsWith("data: ")).map(l => JSON.parse(l.slice(6)) as Record<string, unknown>);
        expect(events).toEqual([{ error: "Access denied" }, { end: true }]);
      } finally {
        spy.mockRestore();
      }
      expect(await Bun.file(join(dir, "a.txt")).text()).toBe("source");
    });
  }

  test("a move that went through says ok, then end", async () => {
    const dir = await scene();
    mkdirSync(join(dir, "into"));
    const res = await transfer("move", [join(dir, "a.txt")], join(dir, "into"));
    const events = res.text.split("\n").filter(l => l.startsWith("data: ")).map(l => JSON.parse(l.slice(6)) as Record<string, unknown>);
    expect(events.slice(-2)).toEqual([{ ok: true }, { end: true }]);
  });
});
