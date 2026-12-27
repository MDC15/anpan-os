import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { transferProblem } from "../src/public/app/pages/files/helpers";
import type { FileEntry } from "../src/public/app/pages/files/types";

describe("where a copy or a move may go", () => {
  test("anywhere else is fine", () => {
    expect(transferProblem("move", ["/d/a", "/d/b"], "/e")).toBeNull();
    expect(transferProblem("copy", ["/d/a"], "/d/other")).toBeNull();
    // Segment-wise: /d/ab is not inside /d/a.
    expect(transferProblem("move", ["/d/a"], "/d/ab")).toBeNull();
  });

  test("not the folder they are in", () => {
    expect(transferProblem("move", ["/d/a"], "/d")).toBe("It is already in this folder");
    expect(transferProblem("copy", ["/d/a", "/d/b"], "/d/")).toBe("They are already in this folder");
  });

  test("not a folder being moved or copied, nor anything inside it", () => {
    expect(transferProblem("move", ["/d/a"], "/d/a")).toBe("A folder cannot be moved into itself");
    expect(transferProblem("move", ["/d/x", "/d/a"], "/d/a/deep/er")).toBe("A folder cannot be moved into itself");
    expect(transferProblem("copy", ["/d/a"], "/d/a/sub")).toBe("A folder cannot be copied into itself");
  });
});

/** fetchListing keeps what it reads in the listing cache the Files page shares. */
describe("fetchListing", () => {
  const realFetch = globalThis.fetch;
  const contents = new Map<string, FileEntry[]>();
  const entry = (dir: string, name: string, isDir = false) => ({ name, path: `${dir}/${name}`, isDir }) as FileEntry;

  beforeAll(() => {
    globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const path = new URL(req.url).searchParams.get("path") ?? "/";
      const found = contents.get(path);
      return found ? Response.json(found) : Response.json({ error: "Access denied" }, { status: 403 });
    }) as unknown as typeof fetch;
  });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    (await import("../src/public/app/pages/files/listing-cache")).listingCache.clear();
  });

  test("a listing comes back sorted and is kept", async () => {
    const { fetchListing } = await import("../src/public/app/pages/files/useFolderBrowser");
    const { listingCache } = await import("../src/public/app/pages/files/listing-cache");
    contents.set("/fb", [entry("/fb", "b.txt"), entry("/fb", "z", true), entry("/fb", "a.txt")]);
    const answer = await fetchListing("/fb");
    expect("entries" in answer && answer.entries.map(e => e.name)).toEqual(["z", "a.txt", "b.txt"]);
    expect(listingCache.get("/fb")?.entries.map(e => e.name)).toEqual(["z", "a.txt", "b.txt"]);
  });

  test("a folder that cannot be read answers why, and is no longer kept", async () => {
    const { fetchListing } = await import("../src/public/app/pages/files/useFolderBrowser");
    const { listingCache } = await import("../src/public/app/pages/files/listing-cache");
    contents.delete("/fb");
    expect(await fetchListing("/fb")).toEqual({ error: "Access denied" });
    expect(listingCache.get("/fb")).toBeUndefined();
  });
});

describe("the folder browser's history", () => {
  test("a shown folder is pushed after the current place, dropping what was ahead", async () => {
    const { nextHistory } = await import("../src/public/app/pages/files/useFolderBrowser");
    const h = { stack: ["/a", "/b", "/c"], idx: 1 };
    expect(nextHistory(h, "push", "/x")).toEqual({ stack: ["/a", "/b", "/x"], idx: 2 });
    expect(nextHistory(h, "push", "/b")).toBe(h);   // not twice in a row
    expect(nextHistory({ stack: [], idx: -1 }, "push", "/a")).toEqual({ stack: ["/a"], idx: 0 });
  });

  test("Back and Forward move only once their folder is shown; a refresh leaves the history", async () => {
    const { nextHistory } = await import("../src/public/app/pages/files/useFolderBrowser");
    const h = { stack: ["/a", "/b"], idx: 1 };
    expect(nextHistory(h, { idx: 0 }, "/a")).toEqual({ stack: ["/a", "/b"], idx: 0 });
    expect(nextHistory(h, "keep", "/b")).toBe(h);
  });
});

/** A read the cache refuses (its folder was forgotten after it set off) is read once more. */
describe("fetchListing after the folder was forgotten mid-read", () => {
  const realFetch = globalThis.fetch;
  afterAll(async () => {
    globalThis.fetch = realFetch;
    (await import("../src/public/app/pages/files/listing-cache")).listingCache.clear();
  });

  test("the out-of-date answer is not shown: the folder is read again", async () => {
    const { fetchListing } = await import("../src/public/app/pages/files/useFolderBrowser");
    const { listingCache } = await import("../src/public/app/pages/files/listing-cache");
    let reads = 0;
    globalThis.fetch = (async () => {
      reads++;
      if (reads === 1) {
        // A job writes into the folder while the first read is on its way.
        listingCache.invalidate("/fx");
        return Response.json([{ name: "old.txt", path: "/fx/old.txt", isDir: false }]);
      }
      return Response.json([
        { name: "old.txt", path: "/fx/old.txt", isDir: false },
        { name: "extracted", path: "/fx/extracted", isDir: true },
      ]);
    }) as unknown as typeof fetch;
    const answer = await fetchListing("/fx");
    expect(reads).toBe(2);
    expect("entries" in answer && answer.entries.map(e => e.name)).toEqual(["extracted", "old.txt"]);
    expect(listingCache.get("/fx")?.entries.map(e => e.name)).toEqual(["extracted", "old.txt"]);
  });
});

describe("fetchListing when the second read is refused too", () => {
  const realFetch = globalThis.fetch;
  afterAll(async () => {
    globalThis.fetch = realFetch;
    (await import("../src/public/app/pages/files/listing-cache")).listingCache.clear();
  });

  test("its entries are not shown as current: it says the folder changed", async () => {
    const { fetchListing } = await import("../src/public/app/pages/files/useFolderBrowser");
    const { listingCache } = await import("../src/public/app/pages/files/listing-cache");
    globalThis.fetch = (async () => {
      // The folder changes during every read.
      listingCache.invalidate("/fy");
      return Response.json([{ name: "stale.txt", path: "/fy/stale.txt", isDir: false }]);
    }) as unknown as typeof fetch;
    const answer = await fetchListing("/fy");
    expect("error" in answer && answer.error).toContain("changed while it was being read");
    expect(listingCache.get("/fy")).toBeUndefined();
  });
});

