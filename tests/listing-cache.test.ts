import { test, expect, describe } from "bun:test";
import { ListingCache, compareEntries, sortEntries } from "../src/public/app/pages/files/listing-cache";
import type { FileEntry } from "../src/public/app/pages/files/types";

const entry = (name: string, isDir = false) => ({ name, path: `/d/${name}`, isDir }) as FileEntry;
const list = (...names: string[]) => names.map(n => entry(n));

/** A clock of the test's own, starting above every read mark the tests below use. */
function clock(start = 100) {
  let t = start;
  return () => ++t;
}

describe("ListingCache", () => {
  test("holds listings by normalised path", () => {
    const cache = new ListingCache(3, clock());
    cache.set("/data/", list("a"), 1);
    expect(cache.get("/data")?.entries.map(e => e.name)).toEqual(["a"]);
    expect(cache.get("//data//")?.readAt).toBe(1);
    expect(cache.get("/other")).toBeUndefined();
  });

  test("drops the least recently used folder when full; reading one makes it recent", () => {
    const cache = new ListingCache(3, clock());
    cache.set("/a", [], 1);
    cache.set("/b", [], 2);
    cache.set("/c", [], 3);
    cache.get("/a");                 // /a is now the most recent; /b the least
    cache.set("/d", [], 4);
    expect(cache.paths()).toEqual(["/c", "/a", "/d"]);
  });

  test("a listing read earlier never replaces one read later", () => {
    const cache = new ListingCache(undefined, clock(0));
    expect(cache.set("/a", list("new"), 5)).toBe(true);
    expect(cache.set("/a", list("old"), 4)).toBe(false);
    expect(cache.get("/a")?.entries.map(e => e.name)).toEqual(["new"]);
    expect(cache.set("/a", list("newer"), 6)).toBe(true);
    expect(cache.get("/a")?.entries.map(e => e.name)).toEqual(["newer"]);
  });

  test("invalidate forgets one folder; invalidateTree the folder and all inside it", () => {
    const cache = new ListingCache(undefined, clock(0));
    for (const p of ["/m", "/m/a", "/m/a/b", "/m-backup", "/x"]) cache.set(p, [], 1);
    cache.invalidate("/x");
    expect(cache.paths()).toEqual(["/m", "/m/a", "/m/a/b", "/m-backup"]);
    cache.invalidateTree("/m/");
    // Segment-wise: /m-backup is not inside /m.
    expect(cache.paths()).toEqual(["/m-backup"]);
  });

  test("invalidateTree of / forgets everything; clear too", () => {
    const cache = new ListingCache(undefined, clock(0));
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

describe("forgetting a folder holds off reads from before", () => {
  test("a read that set off before invalidate is not kept; one after is", () => {
    const now = clock(10);
    const cache = new ListingCache(30, now);
    const readAt = now();          // a read of /a sets off ...
    cache.invalidate("/a");        // ... a move changes /a meanwhile ...
    expect(cache.set("/a", list("moved-away"), readAt)).toBe(false);   // ... its answer is old
    expect(cache.get("/a")).toBeUndefined();
    expect(cache.set("/a", list("fresh"), now())).toBe(true);
  });

  test("invalidateTree holds off reads of the folder and of everything inside it", () => {
    const now = clock(10);
    const cache = new ListingCache(30, now);
    const readAt = now();
    cache.invalidateTree("/m");
    expect(cache.set("/m", [], readAt)).toBe(false);
    expect(cache.set("/m/a/b", [], readAt)).toBe(false);
    // Segment-wise: /m-backup is not inside /m.
    expect(cache.set("/m-backup", [], readAt)).toBe(true);
    expect(cache.set("/m/a", [], now())).toBe(true);
  });

  test("clear holds off every read from before it", () => {
    const now = clock(10);
    const cache = new ListingCache(30, now);
    const readAt = now();
    cache.clear();
    expect(cache.set("/x", [], readAt)).toBe(false);
    expect(cache.set("/x", [], now())).toBe(true);
  });

  test("however many folders are forgotten, an old read stays held off", () => {
    const now = clock(10);
    const cache = new ListingCache(30, now);
    const readAt = now();
    cache.invalidate("/target");
    for (let i = 0; i < 500; i++) cache.invalidate(`/other/${i}`);
    expect(cache.set("/target", [], readAt)).toBe(false);
  });
});


describe("forgetting, finer points", () => {
  test("forgetting a folder alone does not shorten what forgetting its tree covers", () => {
    const now = clock(10);
    const cache = new ListingCache(30, now);
    const before = now();
    cache.invalidateTree("/m");
    const between = now();
    cache.invalidate("/m");
    // A read of something inside /m from before the tree was forgotten stays refused.
    expect(cache.set("/m/a", [], before)).toBe(false);
    expect(cache.set("/m/a", [], between)).toBe(true);
    expect(cache.set("/m", [], between)).toBe(false);
  });

  test("a failed read does not drop a listing read after it", () => {
    const now = clock(10);
    const cache = new ListingCache(30, now);
    const failedAt = now();
    const newer = now();
    cache.set("/a", list("fresh"), newer);
    cache.failed("/a", failedAt);
    expect(cache.get("/a")?.entries.map(e => e.name)).toEqual(["fresh"]);
  });

  test("a failed read drops an older listing, and holds off reads from before it", () => {
    const now = clock(10);
    const cache = new ListingCache(30, now);
    const older = now();
    cache.set("/a", list("old"), older);
    const evenOlder = older;   // a read that set off with the one held
    const failedAt = now();
    cache.failed("/a", failedAt);
    expect(cache.get("/a")).toBeUndefined();
    expect(cache.set("/a", list("old"), evenOlder)).toBe(false);
    expect(cache.set("/a", list("new"), now())).toBe(true);
  });
});
