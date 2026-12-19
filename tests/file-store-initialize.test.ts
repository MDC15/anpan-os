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

const realFetch = globalThis.fetch;

beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/api/files/home") {
      await Bun.sleep(50);
      return Response.json({ path: "/home/u" });
    }
    if (url.pathname === "/api/files/config") {
      return Response.json({ startPath: "", persistLastPath: false, lastPath: "", bookmarks: [] });
    }
    if (url.pathname === "/api/files/list") {
      const path = url.searchParams.get("path") ?? "";
      listed.push(path);
      await Bun.sleep(listDelay.get(path) ?? 0);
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
