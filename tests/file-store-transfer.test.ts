import { test, expect, beforeAll, afterAll } from "bun:test";
import type { FileEntry } from "../src/public/app/pages/files/types";

/**
 * Copy to… and Move to… go through the paste's own path: the streamed copy or move, its
 * progress dialog, and a re-read of what changed. These drive the real store with the
 * network replaced by a fake that streams the server's answer.
 */

const realFetch = globalThis.fetch;
const contents = new Map<string, FileEntry[]>();
const listCount = new Map<string, number>();
const posted: { route: string; body: unknown }[] = [];
let answer: object[] = [{ ok: true }];

const entry = (dir: string, name: string, isDir = false) => ({ name, path: `${dir}/${name}`, isDir }) as FileEntry;

beforeAll(() => {
  globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    if (url.pathname === "/api/files/list") {
      const path = url.searchParams.get("path") ?? "/";
      listCount.set(path, (listCount.get(path) ?? 0) + 1);
      return Response.json(contents.get(path) ?? []);
    }
    if (url.pathname === "/api/files/move" || url.pathname === "/api/files/copy") {
      posted.push({ route: url.pathname, body: await req.json() });
      const text = answer.map(m => `data: ${JSON.stringify(m)}\n\n`).join("");
      return new Response(text, { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({ error: "offline" }, { status: 401 });
  }) as unknown as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  const { useFileStore } = await import("../src/public/app/stores/fileStore");
  const { listingCache } = await import("../src/public/app/pages/files/listing-cache");
  useFileStore.setState(useFileStore.getInitialState(), true);
  listingCache.clear();
});

async function load() {
  const { useFileStore } = await import("../src/public/app/stores/fileStore");
  const { listingCache } = await import("../src/public/app/pages/files/listing-cache");
  return { useFileStore, listingCache };
}

test("a move goes to the server's move, re-reads the folder it took from, and forgets what moved", async () => {
  const { useFileStore, listingCache } = await load();
  // Other files' tests share the cache: start from an empty one.
  listingCache.clear();
  contents.set("/src", [entry("/src", "a", true), entry("/src", "b")]);
  contents.set("/src/a", [entry("/src/a", "inside")]);
  contents.set("/dst", []);
  await useFileStore.getState().navigateTo("/src/a");
  await useFileStore.getState().navigateTo("/dst");
  await useFileStore.getState().navigateTo("/src");
  useFileStore.getState().setClipboard("cut", ["/src/a", "/src/b"]);
  const before = listCount.get("/src") ?? 0;
  answer = [{ log: "renamed '/src/a' -> '/dst/a'" }, { ok: true }];

  expect(await useFileStore.getState().transfer("move", ["/src/a"], "/dst")).toBe(true);
  expect(posted.at(-1)).toEqual({ route: "/api/files/move", body: { sources: ["/src/a"], destination: "/dst" } });
  expect(listCount.get("/src")).toBeGreaterThan(before);
  // The folder moved away and the destination are no longer kept; the source was re-read.
  expect(listingCache.paths()).toEqual(["/src"]);
  // The moved entry leaves a pending cut; the other stays to be pasted.
  expect(useFileStore.getState().clipboard).toEqual({ op: "cut", paths: ["/src/b"] });
  expect(useFileStore.getState().opProgress).toMatchObject({ done: true, error: "", logs: ["renamed '/src/a' -> '/dst/a'"] });
});

test("a copy leaves the clipboard and the source alone", async () => {
  const { useFileStore } = await load();
  useFileStore.getState().setClipboard("copy", ["/src/b"]);
  answer = [{ ok: true }];
  expect(await useFileStore.getState().transfer("copy", ["/src/b"], "/dst")).toBe(true);
  expect(posted.at(-1)?.route).toBe("/api/files/copy");
  expect(useFileStore.getState().clipboard).toEqual({ op: "copy", paths: ["/src/b"] });
});

test("a failure is shown in the progress dialog and resolves false", async () => {
  const { useFileStore } = await load();
  answer = [{ error: "Move failed with exit code 1" }];
  expect(await useFileStore.getState().transfer("move", ["/src/b"], "/dst")).toBe(false);
  expect(useFileStore.getState().opProgress).toMatchObject({ done: true, error: "Move failed with exit code 1" });
});

test("pasting what was cut empties the clipboard once it went through", async () => {
  const { useFileStore } = await load();
  useFileStore.getState().setClipboard("cut", ["/src/b"]);
  answer = [{ ok: true }];
  await useFileStore.getState().pasteClipboard("/dst");
  expect(posted.at(-1)).toEqual({ route: "/api/files/move", body: { sources: ["/src/b"], destination: "/dst" } });
  expect(useFileStore.getState().clipboard).toBeNull();
});

test("a copy into a folder holding one of the same name forgets what was kept inside it", async () => {
  const { useFileStore, listingCache } = await load();
  contents.set("/dst", [entry("/dst", "album", true)]);
  contents.set("/dst/album", [entry("/dst/album", "old.flac")]);
  contents.set("/src", [entry("/src", "album", true)]);
  await useFileStore.getState().navigateTo("/dst/album");
  await useFileStore.getState().navigateTo("/src");
  expect(listingCache.get("/dst/album")).toBeDefined();
  answer = [{ ok: true }];
  // cp -r merges /src/album into the /dst/album already there.
  expect(await useFileStore.getState().transfer("copy", ["/src/album"], "/dst")).toBe(true);
  expect(listingCache.get("/dst/album")).toBeUndefined();
});

test("a destination the server refuses as not a folder is said so", async () => {
  const { useFileStore } = await load();
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response('data: {"error":"The destination is not a folder: /dst/f"}\n\n',
    { status: 409, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
  try {
    expect(await useFileStore.getState().transfer("copy", ["/src/b"], "/dst/f")).toBe(false);
  } finally {
    globalThis.fetch = original;
  }
  expect(useFileStore.getState().opProgress?.error).toContain("not a folder");
});

test("a stream that ends without saying how is an unknown outcome: the folders are read again", async () => {
  const { useFileStore, listingCache } = await load();
  contents.set("/u-src", [entry("/u-src", "f")]);
  contents.set("/u-dst", []);
  await useFileStore.getState().navigateTo("/u-dst");
  await useFileStore.getState().navigateTo("/u-src");
  expect(listingCache.get("/u-dst")).toBeDefined();
  const before = listCount.get("/u-src") ?? 0;
  answer = [{ log: "moving f" }];   // and then the stream just ends
  expect(await useFileStore.getState().transfer("move", ["/u-src/f"], "/u-dst")).toBe(false);
  const progress = useFileStore.getState().opProgress;
  expect(progress?.done).toBe(true);
  expect(progress?.error).toContain("the result is unknown");
  expect(listCount.get("/u-src")).toBeGreaterThan(before);
  expect(listingCache.get("/u-dst")).toBeUndefined();
});

