import { test, expect, describe } from "bun:test";
import { contextTargets, itemCount, normalizePath, selectionWithContextEntry, summarizeNames } from "../src/public/app/pages/files/helpers";
import type { FileEntry } from "../src/public/app/pages/files/types";

/**
 * Opening the context menu on an entry adds it to the checked entries: the menu's
 * multi-entry actions (Copy, Cut, Compress, Delete) then act on everything checked, which
 * always includes what was right-clicked. It used to act on the selection only when the
 * clicked row was part of it, and on that row alone otherwise.
 */
describe("context menu selection", () => {
  test("nothing checked: the clicked entry becomes the only checked one", () => {
    expect([...selectionWithContextEntry(new Set(), "/d/a")]).toEqual(["/d/a"]);
  });

  test("an unchecked entry is added to what is checked, which stays", () => {
    const before = new Set(["/d/a", "/d/b", "/d/c"]);
    const after = selectionWithContextEntry(before, "/d/d");
    expect([...after].sort()).toEqual(["/d/a", "/d/b", "/d/c", "/d/d"]);
    expect([...before]).toEqual(["/d/a", "/d/b", "/d/c"]);   // not changed in place
  });

  test("an already checked entry leaves the selection as it is, the same set", () => {
    const before = new Set(["/d/a", "/d/b"]);
    expect(selectionWithContextEntry(before, "/d/b")).toBe(before);
  });
});

describe("what the menu acts on", () => {
  const entry = (name: string): FileEntry => ({
    name, path: `/d/${name}`, isDir: false, size: 1, modified: 0, ext: "txt", mode: "644", uid: 0, gid: 0,
  });
  const entries = ["a", "b", "c", "d"].map(entry);

  test("the checked entries in listing order, taken when the menu opens", () => {
    const selected = selectionWithContextEntry(new Set(["/d/c", "/d/a"]), "/d/d");
    expect(contextTargets(entries, selected, entries[3]!).map(e => e.name)).toEqual(["a", "c", "d"]);
  });

  test("never empty: the clicked entry is there even if the selection lost it", () => {
    expect(contextTargets(entries, new Set(), entries[1]!).map(e => e.name)).toEqual(["b"]);
  });
});

describe("naming what an action applies to", () => {
  test("counts", () => {
    expect(itemCount(1)).toBe("1 item");
    expect(itemCount(4)).toBe("4 items");
  });

  test("a long list is cut with 'and N more'; one over the limit is listed whole", () => {
    const names = Array.from({ length: 12 }, (_, i) => `f${i}`);
    expect(summarizeNames(names, 8)).toEqual({ shown: names.slice(0, 8), more: 4 });
    expect(summarizeNames(names.slice(0, 9), 8)).toEqual({ shown: names.slice(0, 9), more: 0 });
    expect(summarizeNames(["a", "b"])).toEqual({ shown: ["a", "b"], more: 0 });
  });
});

describe("folder keys", () => {
  test("a picked destination is spelled as the folder on screen", () => {
    expect(normalizePath("/data/")).toBe("/data");
    expect(normalizePath("//data//sub/")).toBe("/data/sub");
    expect(normalizePath("/")).toBe("/");
  });

  test("dot segments are resolved as the server does (Node's resolve), so a folder has one spelling", () => {
    expect(normalizePath("/DATA/media/..")).toBe("/DATA");
    expect(normalizePath("/a/./b")).toBe("/a/b");
    expect(normalizePath("/a/b/../c/")).toBe("/a/c");
    expect(normalizePath("/a/b/../../..")).toBe("/");
    expect(normalizePath("/../x")).toBe("/x");
    // A name that only looks like one is a name.
    expect(normalizePath("/a/..b/.c/...")).toBe("/a/..b/.c/...");
  });
});
