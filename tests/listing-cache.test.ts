import { test, expect, describe } from "bun:test";
import { ListingCache, compareEntries, sortEntries } from "../src/public/app/pages/files/listing-cache";
import type { FileEntry } from "../src/public/app/pages/files/types";

const entry = (name: string, isDir = false) => ({ name, path: `/d/${name}`, isDir }) as FileEntry;
const list = (...names: string[]) => names.map(n => entry(n));

describe("ListingCache", () => {
  test("holds listings by normalised path", () => {
    const cache = new ListingCache(3);
    cache.set("/data/", list("a"), 1);
    expect(cache.get("/data")?.entries.map(e => e.name)).toEqual(["a"]);
    expect(cache.get("//data//")?.readAt).toBe(1);
    expect(cache.get("/other")).toBeUndefined();
  });

  test("drops the least recently used folder when full; reading one makes it recent", () => {
    const cache = new ListingCache(3);
    cache.set("/a", [], 1);
    cache.set("/b", [], 2);
    cache.set("/c", [], 3);
    cache.get("/a");                 // /a is now the most recent; /b the least
    cache.set("/d", [], 4);
    expect(cache.paths()).toEqual(["/c", "/a", "/d"]);
  });

  test("a listing read earlier never replaces one read later", () => {
    const cache = new ListingCache();
    expect(cache.set("/a", list("new"), 5)).toBe(true);
    expect(cache.set("/a", list("old"), 4)).toBe(false);
    expect(cache.get("/a")?.entries.map(e => e.name)).toEqual(["new"]);
    expect(cache.set("/a", list("newer"), 6)).toBe(true);
    expect(cache.get("/a")?.entries.map(e => e.name)).toEqual(["newer"]);
  });

  test("invalidate forgets one folder; invalidateTree the folder and all inside it", () => {
    const cache = new ListingCache();
    for (const p of ["/m", "/m/a", "/m/a/b", "/m-backup", "/x"]) cache.set(p, [], 1);
    cache.invalidate("/x");
    expect(cache.paths()).toEqual(["/m", "/m/a", "/m/a/b", "/m-backup"]);
    cache.invalidateTree("/m/");
    // Segment-wise: /m-backup is not inside /m.
    expect(cache.paths()).toEqual(["/m-backup"]);
  });

  test("invalidateTree of / forgets everything; clear too", () => {
    const cache = new ListingCache();
    cache.set("/", [], 1);
    cache.set("/a", [], 1);
    cache.invalidateTree("/");
    expect(cache.paths()).toEqual([]);
    cache.set("/a", [], 1);
    cache.clear();
    expect(cache.paths()).toEqual([]);
  });
});

describe("listing order", () => {
  test("folders first, then by name, the way localeCompare ordered them", () => {
    const names = ["b.txt", "A.txt", "zeta", "Ä.txt", "10.txt", "9.txt", "_x"];
    const entries = [...names.map(n => entry(n)), entry("sub", true), entry("Dir", true)];
    const sorted = sortEntries([...entries]).map(e => e.name);
    expect(sorted.slice(0, 2)).toEqual(["Dir", "sub"]);
    const expected = [...names].sort((a, b) => a.localeCompare(b));
    expect(sorted.slice(2)).toEqual(expected);
  });

  test("compareEntries puts a folder before a file whatever their names", () => {
    expect(compareEntries(entry("z", true), entry("a"))).toBeLessThan(0);
    expect(compareEntries(entry("a"), entry("z", true))).toBeGreaterThan(0);
  });
});
