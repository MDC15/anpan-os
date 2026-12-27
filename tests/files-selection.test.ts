import { test, expect, describe } from "bun:test";
import { contextTargets, copyPathText, itemCount, normalizePath, selectionWithContextEntry, summarizeNames } from "../src/public/app/pages/files/helpers";
import type { FileEntry } from "../src/public/app/pages/files/types";

/**
 * Opening the context menu follows Explorer and Finder: on an entry that is checked, the
 * whole selection stays and the menu acts on all of it; on any other entry, that entry alone
 * becomes the selection. It used to be added to what was checked, so each right-click grew
 * the selection and a menu meant for one file acted on others checked earlier.
 */
describe("context menu selection", () => {
  test("nothing checked: the clicked entry becomes the only checked one", () => {
    expect([...selectionWithContextEntry(new Set(), "/d/a")]).toEqual(["/d/a"]);
  });

  test("an unchecked entry replaces what is checked", () => {
    const before = new Set(["/d/a", "/d/b", "/d/c"]);
    const after = selectionWithContextEntry(before, "/d/d");
    expect([...after]).toEqual(["/d/d"]);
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
    const selected = selectionWithContextEntry(new Set(["/d/c", "/d/a", "/d/d"]), "/d/d");
    expect(contextTargets(entries, selected, entries[3]!).map(e => e.name)).toEqual(["a", "c", "d"]);
  });

  test("a right-click outside the selection acts on that entry alone", () => {
    const selected = selectionWithContextEntry(new Set(["/d/c", "/d/a"]), "/d/b");
    expect(contextTargets(entries, selected, entries[1]!).map(e => e.name)).toEqual(["b"]);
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

describe("Copy Path", () => {
  const e = (name: string, isDir = false) => ({ name, path: `/data/media/${name}`, isDir });

  test("full path, name, and name without the extension", () => {
    const one = [e("song.flac")];
    expect(copyPathText(one, "path")).toBe("/data/media/song.flac");
    expect(copyPathText(one, "name")).toBe("song.flac");
    expect(copyPathText(one, "stem")).toBe("song");
  });

  test("several entries: one per line, in listing order", () => {
    const many = [e("Albums", true), e("a.tar.gz"), e(".env")];
    expect(copyPathText(many, "path")).toBe("/data/media/Albums\n/data/media/a.tar.gz\n/data/media/.env");
    expect(copyPathText(many, "stem")).toBe("Albums\na.tar\n.env");
  });

  test("a folder whose name has a dot keeps it whole", () => {
    expect(copyPathText([e("v1.2", true)], "stem")).toBe("v1.2");
  });
});
