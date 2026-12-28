import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIST_CONCURRENCY, listDir, mapBounded } from "../src/lib/list-dir";

/**
 * The folder listing stats its entries several at a time. These check that doing so changes
 * nothing about the answer: the same entries, in readdir's order, with the ones that cannot
 * be stat'd (a broken link here) still left out.
 */
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "anpan-listdir-"));
  for (let i = 0; i < 150; i++) await Bun.write(join(dir, `file-${i}.TXT`), "x".repeat(i));
  mkdirSync(join(dir, "sub"));
  symlinkSync(join(dir, "missing-target"), join(dir, "broken-link"));
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("listDir", () => {
  test("stats in parallel give the same listing as one at a time", async () => {
    const serial = await listDir(dir, 1);
    const parallel = await listDir(dir, LIST_CONCURRENCY);
    expect(parallel).toEqual(serial);
    expect(parallel).toHaveLength(151);
  });

  test("an entry that cannot be stat'd is skipped, the rest are described", async () => {
    const entries = await listDir(dir);
    expect(entries.some(e => e.name === "broken-link")).toBe(false);
    const sub = entries.find(e => e.name === "sub")!;
    expect(sub).toMatchObject({ isDir: true, size: 0, ext: "", path: join(dir, "sub") });
    const file = entries.find(e => e.name === "file-7.TXT")!;
    expect(file).toMatchObject({ isDir: false, size: 7, ext: "txt" });
    expect(file.mode).toMatch(/^[0-7]{3}$/);
  });

  test("a folder that cannot be read throws", async () => {
    await expect(listDir(join(dir, "nope"))).rejects.toThrow();
  });
});

describe("mapBounded", () => {
  test("keeps the items' order whatever order they finish in, and never runs more than the limit", async () => {
    let running = 0, most = 0;
    const out = await mapBounded([30, 5, 20, 1, 10, 0, 15], 3, async (ms, i) => {
      running++; most = Math.max(most, running);
      await Bun.sleep(ms);
      running--;
      return i * 2;
    });
    expect(out).toEqual([0, 2, 4, 6, 8, 10, 12]);
    expect(most).toBe(3);
  });

  test("an empty list answers at once", async () => {
    expect(await mapBounded([], 8, async () => 1)).toEqual([]);
  });
});
