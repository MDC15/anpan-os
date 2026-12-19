import { test, expect, beforeAll, afterAll } from "bun:test";

/**
 * Files' first load reads the home folder and settings, then opens a folder. Opened again
 * with a folder asked for (Open in Files) while that first load still ran, Files once went
 * there at once, and the first load then opened home last, over it. These drive the real
 * store with the network replaced, and the replies held back long enough to ask meanwhile.
 */

/** How long each listing takes, by folder. */
const listDelay = new Map<string, number>();
/** Every folder listed, in order. */
const listed: string[] = [];
/** Folders whose listing is refused (after its delay). */
const listRefused = new Set<string>();
/** The configured start folder the settings reply gives. */
let configStartPath = "";

const realFetch = globalThis.fetch;

beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/api/files/home") {
      await Bun.sleep(50);
      return Response.json({ path: "/home/u" });
    }
    if (url.pathname === "/api/files/config") {
      return Response.json({ startPath: configStartPath, persistLastPath: false, lastPath: "", bookmarks: [] });
    }
    if (url.pathname === "/api/files/list") {
      const path = url.searchParams.get("path") ?? "";
      listed.push(path);
      await Bun.sleep(listDelay.get(path) ?? 0);
      if (listRefused.has(path)) return Response.json({ error: "denied" }, { status: 403 });
      return Response.json([]);
    }
    return Response.json({ error: "offline" }, { status: 401 });
  }) as unknown as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

/** Poll until `cond` holds, or give up after `ms`. */
async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(10)) if (cond()) return true;
  return cond();
}

test("a folder asked for while the first load runs is the one shown, never replaced by home", async () => {
  const { useFileStore } = await import("../src/public/app/stores/fileStore");
  const store = () => useFileStore.getState();
  listDelay.set("/srv/a", 100);

  store().initialize();
  // Before the first load has its home folder: it goes here in place of home.
  store().initialize("/srv/a");
  expect(await waitFor(() => listed.includes("/srv/a"), 1000)).toBe(true);
  // While it opens that folder: shown after it, so it lands last.
  store().initialize("/srv/b");

  expect(await waitFor(() => store().currentPath === "/srv/b", 1000)).toBe(true);
  await Bun.sleep(150);
  expect(store().currentPath).toBe("/srv/b");
  expect(listed).not.toContain("/home/u");

  // Once the first load has ended, a folder asked for is opened at once.
  store().initialize("/srv/c");
  expect(await waitFor(() => store().currentPath === "/srv/c", 1000)).toBe(true);
});

/** Starts Files over, as on a fresh page: the store is one per module. */
async function freshStore() {
  const { useFileStore } = await import("../src/public/app/stores/fileStore");
  useFileStore.setState({ initialized: false, currentPath: "", navHistory: { stack: [], idx: -1 } });
  listed.length = 0;
  return () => useFileStore.getState();
}

test("a folder opened after the first load ends stays shown when one queued during it answers later", async () => {
  const store = await freshStore();
  listDelay.set("/home/u", 100);
  listDelay.set("/srv/b2", 300);

  store().initialize();
  // Asked for while the first load opens home: queued, and opened when it ends.
  expect(await waitFor(() => listed.includes("/home/u"), 1000)).toBe(true);
  store().initialize("/srv/b2");
  expect(await waitFor(() => listed.includes("/srv/b2"), 1000)).toBe(true);

  // The first load has ended: this one opens at once, and answers before the queued one.
  store().initialize("/srv/c2");
  expect(await waitFor(() => store().currentPath === "/srv/c2", 1000)).toBe(true);
  await Bun.sleep(400);
  expect(store().currentPath).toBe("/srv/c2");
  expect(store().loadingDir).toBe(false);
  const { stack, idx } = store().navHistory;
  expect(stack[idx]).toBe("/srv/c2");
  expect(stack).not.toContain("/srv/b2");
});

test("a configured start folder overtaken by one opened meanwhile neither warns nor falls back to home", async () => {
  const { useToastStore } = await import("../src/public/app/stores/toastStore");
  const store = await freshStore();
  configStartPath = "/srv/slow";
  listDelay.set("/srv/slow", 200);
  listRefused.add("/srv/slow");
  try {
    store().initialize();
    expect(await waitFor(() => listed.includes("/srv/slow"), 1000)).toBe(true);
    // Opened in Files while the start folder is still being listed.
    await store().navigateTo("/srv/d");
    expect(store().currentPath).toBe("/srv/d");

    await Bun.sleep(300);
    expect(store().currentPath).toBe("/srv/d");
    expect(store().navError).toBe("");
    expect(listed).not.toContain("/home/u");
    expect(useToastStore.getState().toasts.filter(t => t.type === "error")).toEqual([]);
  } finally {
    configStartPath = "";
    listRefused.clear();
  }
});

test("a refresh of the shown folder answering while another is being opened does not take over", async () => {
  const store = await freshStore();
  await store().navigateTo("/srv/a3");
  expect(store().currentPath).toBe("/srv/a3");
  listDelay.set("/srv/b3", 200);
  listDelay.set("/srv/a3", 50);

  // Going to b3; meanwhile an upload (or a rename, a delete...) finishes in a3 and re-reads it.
  const going = store().navigateTo("/srv/b3");
  expect(await store().loadDirContent("/srv/a3")).toBe("superseded");
  expect(store().currentPath).toBe("/srv/a3");
  // b3 is still on its way: its spinner stays.
  expect(store().loadingDir).toBe(true);

  await going;
  expect(store().currentPath).toBe("/srv/b3");
  expect(store().loadingDir).toBe(false);
  const { stack, idx } = store().navHistory;
  expect(stack[idx]).toBe("/srv/b3");

  // Opened, b3 refreshes as the shown folder again.
  listDelay.delete("/srv/b3");
  expect(await store().loadDirContent("/srv/b3")).toBe("loaded");
});

test("after a folder fails to open, the folder still shown refreshes", async () => {
  const store = await freshStore();
  await store().navigateTo("/srv/a4");
  listRefused.add("/srv/denied");
  try {
    await store().navigateTo("/srv/denied");
    expect(store().currentPath).toBe("/srv/a4");
    expect(await store().loadDirContent("/srv/a4")).toBe("loaded");
    expect(store().loadingDir).toBe(false);
  } finally {
    listRefused.clear();
  }
});
