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
/** What GET /api/files/size answers: a size, or null for a failure. */
let sizeAnswer: string | null = "1.0 MB";
/** What POST /api/files/mkdir answers. */
let mkdirAnswer: { status: number; body: unknown } = { status: 200, body: { ok: true } };
/** A listing to hold until its gate opens: the next one of `path`. */
let listGate: { path: string; gate: Promise<void> } | null = null;
/** When set, the copy/move answer is this body instead of `answer`. */
let rawBody: ReadableStream<Uint8Array> | null = null;
/** When set, the next copy/move answers with this status and no stream. */
let transferStatus: number | null = null;

const entry = (dir: string, name: string, isDir = false) => ({ name, path: `${dir}/${name}`, isDir }) as FileEntry;

beforeAll(() => {
  globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    if (url.pathname === "/api/files/list") {
      const path = url.searchParams.get("path") ?? "/";
      listCount.set(path, (listCount.get(path) ?? 0) + 1);
      const snapshot = contents.get(path) ?? [];
      if (listGate && path === listGate.path) { const gate = listGate.gate; listGate = null; await gate; }
      return Response.json(snapshot);
    }
    if (url.pathname === "/api/files/size") {
      return sizeAnswer === null ? Response.json({ error: "du failed" }, { status: 500 }) : Response.json({ size: sizeAnswer });
    }
    if (url.pathname === "/api/files/mkdir") {
      posted.push({ route: url.pathname, body: await req.json() });
      return Response.json(mkdirAnswer.body, { status: mkdirAnswer.status });
    }
    if (url.pathname === "/api/files/move" || url.pathname === "/api/files/copy") {
      posted.push({ route: url.pathname, body: await req.json() });
      if (transferStatus !== null) { const status = transferStatus; transferStatus = null; return Response.json({}, { status }); }
      if (rawBody) { const body = rawBody; rawBody = null; return new Response(body, { headers: { "content-type": "text/event-stream" } }); }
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
  answer = [{ error: "Move failed with exit code 1" }, { end: true }];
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
  for (let i = 0; i < 50 && (listCount.get("/u-src") ?? 0) <= before; i++) await Bun.sleep(10);
  expect(listCount.get("/u-src")).toBeGreaterThan(before);
  expect(listingCache.get("/u-dst")).toBeUndefined();
});

/** A stream that sends `events`, then breaks while being read. */
function breakingStream(events: object[]): ReadableStream<Uint8Array> {
  const chunks = events.map(m => new TextEncoder().encode(`data: ${JSON.stringify(m)}\n\n`));
  return new ReadableStream({
    pull(controller) {
      const next = chunks.shift();
      if (next) controller.enqueue(next);
      else controller.error(new Error("connection reset"));
    },
  });
}

test("an error for one source does not end it: the stream is read to its end, and the errors are shown", async () => {
  const { useFileStore } = await load();
  answer = [
    { error: "Source no longer exists, skipped: /src/gone" },
    { log: "copied /src/b" },
    { error: "Source no longer exists, skipped: /src/gone2" },
    { log: "copied /src/c" },
    { end: true },
  ];
  expect(await useFileStore.getState().transfer("copy", ["/src/gone", "/src/b", "/src/gone2", "/src/c"], "/dst")).toBe(false);
  const progress = useFileStore.getState().opProgress;
  expect(progress?.done).toBe(true);
  expect(progress?.logs).toContain("copied /src/c");
  // Every skipped source is told, not only the last one.
  expect(progress?.error).toBe("Source no longer exists, skipped: /src/gone\nSource no longer exists, skipped: /src/gone2");
});

test("a stream that breaks after it said ok is still a success", async () => {
  const { useFileStore } = await load();
  rawBody = breakingStream([{ ok: true }]);
  expect(await useFileStore.getState().transfer("copy", ["/src/b"], "/dst")).toBe(true);
  expect(useFileStore.getState().opProgress).toMatchObject({ done: true, error: "" });
});

test("a stream that breaks after an error keeps the server's message", async () => {
  const { useFileStore } = await load();
  rawBody = breakingStream([{ error: "Copy failed with exit code 23" }]);
  expect(await useFileStore.getState().transfer("copy", ["/src/b"], "/dst")).toBe(false);
  const error = useFileStore.getState().opProgress?.error ?? "";
  expect(error).toStartWith("Copy failed with exit code 23");
  expect(error).toContain("the result is unknown");
});

test("a failure is shown at once, without waiting for the folders to be read again", async () => {
  const { useFileStore } = await load();
  contents.set("/h-src", [entry("/h-src", "f")]);
  await useFileStore.getState().navigateTo("/h-src");
  let open = () => {};
  listGate = { path: "/h-src", gate: new Promise<void>(r => { open = r; }) };
  answer = [{ error: "Move failed with exit code 1" }, { end: true }];
  const done = await Promise.race([
    useFileStore.getState().transfer("move", ["/h-src/f"], "/dst").then(() => "finished"),
    Bun.sleep(500).then(() => "waiting"),
  ]);
  expect(done).toBe("finished");
  expect(useFileStore.getState().opProgress).toMatchObject({ done: true, error: "Move failed with exit code 1" });
  open();
});

test("Wrap in new folder makes the folder exclusively, then moves the entries into it", async () => {
  const { useFileStore } = await load();
  mkdirAnswer = { status: 200, body: { ok: true } };
  answer = [{ ok: true }, { end: true }];
  const failure = await useFileStore.getState().wrapInFolder([entry("/w", "a.jpg"), entry("/w", "b.jpg")], "Trip");
  expect(failure).toBeNull();
  const mkdirCall = posted.findLast(p => p.route === "/api/files/mkdir");
  expect(mkdirCall?.body).toEqual({ path: "/w/Trip", exclusive: true });
  for (let i = 0; i < 50 && posted.at(-1)?.route !== "/api/files/move"; i++) await Bun.sleep(10);
  expect(posted.at(-1)).toEqual({ route: "/api/files/move", body: { sources: ["/w/a.jpg", "/w/b.jpg"], destination: "/w/Trip" } });
});

test("Wrap in new folder refused by the server moves nothing and says why", async () => {
  const { useFileStore } = await load();
  mkdirAnswer = { status: 409, body: { error: '"Trip" already exists' } };
  const before = posted.length;
  expect(await useFileStore.getState().wrapInFolder([entry("/w", "a.jpg")], "Trip")).toBe('"Trip" already exists');
  await Bun.sleep(20);
  expect(posted.slice(before).map(p => p.route)).toEqual(["/api/files/mkdir"]);
  mkdirAnswer = { status: 200, body: { ok: true } };
});

test("Wrap in new folder whose answer says nothing certain moves nothing and re-reads the folder", async () => {
  const { useFileStore } = await load();
  contents.set("/w", [entry("/w", "a.jpg")]);
  await useFileStore.getState().navigateTo("/w");
  // A proxy in front answered: the folder may have been made.
  mkdirAnswer = { status: 502, body: { error: "Bad Gateway" } };
  const before = posted.length;
  const lists = listCount.get("/w") ?? 0;
  try {
    expect(await useFileStore.getState().wrapInFolder([entry("/w", "a.jpg")], "Trip")).toContain("not known");
  } finally {
    mkdirAnswer = { status: 200, body: { ok: true } };
  }
  await Bun.sleep(20);
  expect(posted.slice(before).map(p => p.route)).toEqual(["/api/files/mkdir"]);
  expect(listCount.get("/w") ?? 0).toBeGreaterThan(lists);
});

test("Wrap in new folder with nothing to wrap, or only the folder itself, does nothing", async () => {
  const { useFileStore } = await load();
  const before = posted.length;
  expect(await useFileStore.getState().wrapInFolder([], "X")).toBe("Nothing to wrap");
  expect(await useFileStore.getState().wrapInFolder([entry("/w", "X", true)], "X")).toBe("Nothing to wrap");
  expect(posted.length).toBe(before);
});

test("Wrap in new folder shows the new folder even when the move cannot start", async () => {
  const { useFileStore, listingCache } = await load();
  contents.set("/wm", [entry("/wm", "a.jpg")]);
  await useFileStore.getState().navigateTo("/wm");
  const before = listCount.get("/wm") ?? 0;
  mkdirAnswer = { status: 200, body: { ok: true } };
  transferStatus = 503;
  // The server made the folder: the next listing has it.
  contents.set("/wm", [entry("/wm", "a.jpg"), entry("/wm", "New", true)]);
  expect(await useFileStore.getState().wrapInFolder([entry("/wm", "a.jpg")], "New")).toBeNull();
  const shown = () => useFileStore.getState().entries.some(e => e.name === "New")
    && (listingCache.get("/wm")?.entries ?? []).some(e => e.name === "New");
  for (let i = 0; i < 100 && !shown(); i++) await Bun.sleep(10);
  expect(listCount.get("/wm")).toBeGreaterThan(before);
  expect(shown()).toBe(true);
});

test("Wrap in new folder dismissed while its folder was being made moves nothing into it", async () => {
  const { useFileStore } = await load();
  contents.set("/wc", [entry("/wc", "a.jpg")]);
  await useFileStore.getState().navigateTo("/wc");
  mkdirAnswer = { status: 200, body: { ok: true } };
  const before = posted.length;
  const listedBefore = listCount.get("/wc") ?? 0;
  // The server makes the folder: the next listing has it.
  contents.set("/wc", [entry("/wc", "a.jpg"), entry("/wc", "Kept", true)]);
  const result = await useFileStore.getState().wrapInFolder([entry("/wc", "a.jpg")], "Kept", () => true);
  expect(result).toBe('"Kept" was made; nothing was moved into it.');
  await Bun.sleep(30);
  expect(posted.slice(before).map(p => p.route)).toEqual(["/api/files/mkdir"]);
  // The folder it made is shown all the same, on the page and in the cache.
  const { listingCache } = await load();
  const shown = () => useFileStore.getState().entries.some(e => e.name === "Kept")
    && (listingCache.get("/wc")?.entries ?? []).some(e => e.name === "Kept");
  for (let i = 0; i < 100 && !shown(); i++) await Bun.sleep(10);
  expect(listCount.get("/wc")).toBeGreaterThan(listedBefore);
  expect(shown()).toBe(true);
});

test("Wrap in new folder does not start its move under another copy or move that is running", async () => {
  const { useFileStore } = await load();
  contents.set("/wr", [entry("/wr", "a.jpg")]);
  await useFileStore.getState().navigateTo("/wr");
  mkdirAnswer = { status: 200, body: { ok: true } };
  useFileStore.setState({ opProgress: { title: "Pasting 3 items", logs: [], done: false, error: "" } });
  const before = posted.length;
  try {
    const result = await useFileStore.getState().wrapInFolder([entry("/wr", "a.jpg")], "Later");
    expect(result).toContain("another copy or move is running");
    await Bun.sleep(30);
    expect(posted.slice(before).map(p => p.route)).toEqual(["/api/files/mkdir"]);
    // The running one's progress is left as it was.
    expect(useFileStore.getState().opProgress?.title).toBe("Pasting 3 items");
  } finally {
    useFileStore.setState({ opProgress: null });
  }
});


test("a folder size that cannot be worked out says so, keeping the earlier one", async () => {
  const { useFileStore } = await load();
  sizeAnswer = "1.0 MB";
  expect(await useFileStore.getState().calculateFolderSize("/sized")).toBe(true);
  expect(useFileStore.getState().folderSizes["/sized"]).toBe("1.0 MB");
  sizeAnswer = null;
  try {
    expect(await useFileStore.getState().calculateFolderSize("/sized")).toBe(false);
  } finally {
    sizeAnswer = "1.0 MB";
  }
  // The earlier size is kept: the dialog marks it as from an earlier try.
  expect(useFileStore.getState().folderSizes["/sized"]).toBe("1.0 MB");
});
