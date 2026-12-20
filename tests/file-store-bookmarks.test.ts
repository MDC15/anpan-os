import { test, expect, beforeEach, afterEach } from "bun:test";
import { bookmarkLabel, homeFolder, useFileStore } from "../src/public/app/stores/fileStore";
import { useToastStore } from "../src/public/app/stores/toastStore";
import type { FileBrowserConfig } from "../src/public/app/pages/files/types";

/**
 * Files' Home button goes to the configured start path (else the user's home folder), and
 * bookmarks are added, renamed and removed from the side panel, each change saved at once.
 * These drive the real store with the network replaced. The stores are shared with every
 * other test file in the process, so each test starts from their initial state.
 */

/** Every folder listed, in order. */
const listed: string[] = [];
/** The body of every settings save, in order. */
const saved: Partial<FileBrowserConfig>[] = [];
/** When set, a settings save is refused with this message, as the server does a bad path. */
let refuseSave: string | null = null;
/** How each coming save goes, in order, ahead of `refuseSave`: its delay and its refusal. */
const savePlan: { delay: number; refuse?: string }[] = [];
/** The settings a read gives, and how long it takes; null answers as offline. */
let configReply: Partial<FileBrowserConfig> | null = null;
let configDelay = 0;

const realFetch = globalThis.fetch;

beforeEach(() => {
  listed.length = 0;
  saved.length = 0;
  refuseSave = null;
  savePlan.length = 0;
  configReply = null;
  configDelay = 0;
  useFileStore.setState(useFileStore.getInitialState(), true);
  useToastStore.setState(useToastStore.getInitialState(), true);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    if (url.pathname === "/api/files/list") {
      listed.push(url.searchParams.get("path") ?? "");
      if (url.searchParams.get("path") === "/srv/gone") return Response.json({ error: "Not found" }, { status: 404 });
      return Response.json([]);
    }
    if (url.pathname === "/api/files/config" && request.method === "PATCH") {
      saved.push(await request.json() as Partial<FileBrowserConfig>);
      const plan = savePlan.shift();
      if (plan) await Bun.sleep(plan.delay);
      const refusal = plan ? plan.refuse : refuseSave;
      if (refusal) return Response.json({ error: refusal }, { status: 400 });
      return Response.json({ ok: true });
    }
    if (url.pathname === "/api/files/config" && configReply) {
      await Bun.sleep(configDelay);
      return Response.json({ startPath: "", persistLastPath: false, lastPath: "", bookmarks: [], ...configReply });
    }
    return Response.json({ error: "offline" }, { status: 401 });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

/** The file store as it is now. */
const store = () => useFileStore.getState();

/** Set the loaded settings, as if read from the server. */
function withConfig(patch: Partial<FileBrowserConfig>) {
  useFileStore.setState({ fileBrowserConfig: { ...store().fileBrowserConfig, ...patch } });
}

test("homeFolder is the start path when one is set, else the home folder", () => {
  expect(homeFolder("/srv/media", "/home/u")).toBe("/srv/media");
  expect(homeFolder("  /srv/media  ", "/home/u")).toBe("/srv/media");
  expect(homeFolder("", "/home/u")).toBe("/home/u");
  expect(homeFolder("   ", "/home/u")).toBe("/home/u");
});

test("Home goes to the configured start path", async () => {
  useFileStore.setState({ homePath: "/home/u" });
  withConfig({ startPath: "/srv/media" });
  await store().navigateTo("/srv/other");

  await store().goHome();
  expect(store().currentPath).toBe("/srv/media");
  expect(listed.at(-1)).toBe("/srv/media");
});

test("Home goes to the user's home folder with no start path set", async () => {
  useFileStore.setState({ homePath: "/home/u" });
  await store().navigateTo("/srv/other");

  await store().goHome();
  expect(store().currentPath).toBe("/home/u");
});

test("a bookmark is added under its folder name, or the name given, and only once", async () => {
  await store().addBookmark("/srv/media/music");
  await store().addBookmark("/srv/films", "  Movies ");
  await store().addBookmark("/srv/films", "Again");
  await store().addBookmark("/");

  expect(store().fileBrowserConfig.bookmarks).toEqual([
    { name: "music",  path: "/srv/media/music" },
    { name: "Movies", path: "/srv/films" },
    { name: "/",      path: "/" },
  ]);
  // The repeat changed nothing, so nothing was saved for it.
  expect(saved).toHaveLength(3);
  expect(saved.at(-1)?.bookmarks).toEqual(store().fileBrowserConfig.bookmarks);
  expect(bookmarkLabel("/a/b/")).toBe("b");
});

test("a bookmark is removed and saved, leaving the others", async () => {
  withConfig({ bookmarks: [{ name: "a", path: "/srv/a" }, { name: "b", path: "/srv/b" }] });

  await store().removeBookmark("/srv/a");
  expect(store().fileBrowserConfig.bookmarks).toEqual([{ name: "b", path: "/srv/b" }]);
  expect(saved).toEqual([{ bookmarks: [{ name: "b", path: "/srv/b" }] }]);

  // One that is not there saves nothing.
  await store().removeBookmark("/srv/missing");
  expect(saved).toHaveLength(1);
});

test("a bookmark is renamed; a blank or unchanged name saves nothing", async () => {
  withConfig({ bookmarks: [{ name: "a", path: "/srv/a" }] });

  await store().renameBookmark("/srv/a", "   ");
  await store().renameBookmark("/srv/a", "a");
  expect(saved).toHaveLength(0);

  await store().renameBookmark("/srv/a", " Archive ");
  expect(store().fileBrowserConfig.bookmarks).toEqual([{ name: "Archive", path: "/srv/a" }]);
  expect(saved).toEqual([{ bookmarks: [{ name: "Archive", path: "/srv/a" }] }]);
});

test("a save the server refuses is undone and reported", async () => {
  withConfig({ bookmarks: [{ name: "a", path: "/srv/a" }] });
  refuseSave = 'Bookmark path "/etc" is outside the allowed root';

  expect(await store().addBookmark("/etc")).toBe('Failed to save file browser settings: Bookmark path "/etc" is outside the allowed root');
  expect(store().fileBrowserConfig.bookmarks).toEqual([{ name: "a", path: "/srv/a" }]);
  const errors = useToastStore.getState().toasts.filter(t => t.type === "error");
  expect(errors.map(t => t.message)).toEqual([
    'Failed to save file browser settings: Bookmark path "/etc" is outside the allowed root',
  ]);
});

test("each bookmark action resolves to null once saved", async () => {
  expect(await store().addBookmark("/srv/a")).toBeNull();
  expect(await store().renameBookmark("/srv/a", "A")).toBeNull();
  expect(await store().removeBookmark("/srv/a")).toBeNull();
  // Nothing to do is not a failure.
  expect(await store().removeBookmark("/srv/a")).toBeNull();
});

test("a late refusal puts back only its own fields, not a bookmark saved since", async () => {
  withConfig({ startPath: "/srv/start", bookmarks: [] });
  savePlan.push({ delay: 100, refuse: "startPath is outside the allowed root" }, { delay: 0 });

  const startSave = store().saveFileBrowserConfig({ startPath: "/etc" });
  expect(await store().addBookmark("/srv/new")).toBeNull();
  expect(await startSave).toContain("startPath is outside the allowed root");

  expect(store().fileBrowserConfig.startPath).toBe("/srv/start");
  expect(store().fileBrowserConfig.bookmarks).toEqual([{ name: "new", path: "/srv/new" }]);
});

test("a refused bookmark save is not carried along by a later one", async () => {
  savePlan.push({ delay: 100, refuse: "denied" }, { delay: 0 });

  const first = store().addBookmark("/srv/a");
  const second = store().addBookmark("/srv/b");
  // Both show at once, before either is answered.
  expect(store().fileBrowserConfig.bookmarks.map(b => b.path)).toEqual(["/srv/a", "/srv/b"]);
  expect(await first).toContain("denied");
  expect(await second).toBeNull();
  expect(saved.at(-1)?.bookmarks).toEqual([{ name: "b", path: "/srv/b" }]);
  expect(store().fileBrowserConfig.bookmarks).toEqual([{ name: "b", path: "/srv/b" }]);
});

test("a failed removal is not saved by a rename made while it was on its way", async () => {
  const a = { name: "a", path: "/srv/a" };
  withConfig({ bookmarks: [a, { name: "b", path: "/srv/b" }] });
  savePlan.push({ delay: 100, refuse: "denied" }, { delay: 0 });

  const removal = store().removeBookmark("/srv/a");
  const rename = store().renameBookmark("/srv/b", "B");
  expect(await removal).toContain("denied");
  expect(await rename).toBeNull();
  const kept = [a, { name: "B", path: "/srv/b" }];
  expect(saved.at(-1)?.bookmarks).toEqual(kept);
  expect(store().fileBrowserConfig.bookmarks).toEqual(kept);
});

test("a late refusal does not undo a retry that saved the same value", async () => {
  savePlan.push({ delay: 100, refuse: "startPath is outside the allowed root" }, { delay: 0 });

  const first = store().saveFileBrowserConfig({ startPath: "/etc", persistLastPath: true });
  const retry = store().saveFileBrowserConfig({ startPath: "/srv/ok", persistLastPath: true });
  expect(await first).toContain("outside the allowed root");
  expect(await retry).toBeNull();
  expect(store().fileBrowserConfig.persistLastPath).toBe(true);
  expect(store().fileBrowserConfig.startPath).toBe("/srv/ok");
});

test("Home pressed before the settings have loaded waits for them and goes to the start path", async () => {
  useFileStore.setState({ homePath: "/home/u" });
  configReply = { startPath: "/srv/start" };
  configDelay = 100;

  await store().goHome();
  expect(store().configLoaded).toBe(true);
  expect(store().currentPath).toBe("/srv/start");
  expect(listed).not.toContain("/home/u");
});

test("Home pressed during the first load shares its settings read and lands on the start path", async () => {
  configReply = { startPath: "/srv/start" };
  configDelay = 150;
  let reads = 0;
  const fake = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = input instanceof Request ? input.url : String(input);
    if (raw.includes("/api/files/home")) return Response.json({ path: "/home/u" });
    if (raw.includes("/api/files/config") && (init?.method ?? (input instanceof Request ? input.method : "GET")) === "GET") reads++;
    return fake(input, init);
  }) as unknown as typeof fetch;

  store().initialize();
  // The home folder is known; the settings are still on their way.
  for (let i = 0; i < 100 && store().homePath !== "/home/u"; i++) await Bun.sleep(5);
  expect(store().configLoaded).toBe(false);
  await store().goHome();

  await Bun.sleep(50);
  expect(store().currentPath).toBe("/srv/start");
  expect(listed).not.toContain("/home/u");
  expect(reads).toBe(1);
});

test("a folder opened while Home waits for the settings is kept", async () => {
  useFileStore.setState({ homePath: "/home/u" });
  configReply = { startPath: "/srv/start" };
  configDelay = 100;

  const home = store().goHome();
  await store().navigateTo("/srv/other");
  await home;
  expect(store().currentPath).toBe("/srv/other");
  expect(listed).not.toContain("/srv/start");
});

test("Home pressed during the first load wins over the remembered last folder", async () => {
  configReply = { startPath: "/srv/start", persistLastPath: true, lastPath: "/srv/last" };
  configDelay = 150;
  const fake = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = input instanceof Request ? input.url : String(input);
    if (raw.includes("/api/files/home")) return Response.json({ path: "/home/u" });
    return fake(input, init);
  }) as unknown as typeof fetch;

  store().initialize();
  for (let i = 0; i < 100 && store().homePath !== "/home/u"; i++) await Bun.sleep(5);
  await store().goHome();

  await Bun.sleep(50);
  expect(store().currentPath).toBe("/srv/start");
  expect(listed).not.toContain("/srv/last");
});

test("a save made while the settings are being read is not undone by the answer", async () => {
  const old = { name: "old", path: "/srv/old" };
  configReply = { bookmarks: [old] };
  configDelay = 100;
  withConfig({ bookmarks: [old] });

  const read = store().loadFileBrowserConfig();
  const add = store().addBookmark("/srv/a");
  await Bun.sleep(20);
  // The save waits for the read, so the read cannot answer with a list older than it.
  expect(saved).toHaveLength(0);
  await read;
  expect(await add).toBeNull();
  const both = [old, { name: "a", path: "/srv/a" }];
  expect(saved.at(-1)?.bookmarks).toEqual(both);
  expect(store().fileBrowserConfig.bookmarks).toEqual(both);
});

test("Home with no start path waits for the home folder to be known", async () => {
  configReply = {};
  const fake = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = input instanceof Request ? input.url : String(input);
    if (raw.includes("/api/files/home")) {
      await Bun.sleep(100);
      return Response.json({ path: "/home/u" });
    }
    return fake(input, init);
  }) as unknown as typeof fetch;

  store().initialize();
  await store().goHome();

  await Bun.sleep(50);
  expect(store().currentPath).toBe("/home/u");
  expect(listed).not.toContain("/");
});

test("Home goes to the home folder when the start path is gone", async () => {
  useFileStore.setState({ homePath: "/home/u", homeLoaded: true, configLoaded: true });
  withConfig({ startPath: "/srv/gone" });

  await store().goHome();
  expect(store().currentPath).toBe("/home/u");
  expect(useToastStore.getState().toasts.map(toast => toast.message)).toContain(
    'Configured start path "/srv/gone" is inaccessible — returning to home',
  );
});

