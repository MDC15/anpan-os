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

const realFetch = globalThis.fetch;

beforeEach(() => {
  listed.length = 0;
  saved.length = 0;
  refuseSave = null;
  useFileStore.setState(useFileStore.getInitialState(), true);
  useToastStore.setState(useToastStore.getInitialState(), true);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    if (url.pathname === "/api/files/list") {
      listed.push(url.searchParams.get("path") ?? "");
      return Response.json([]);
    }
    if (url.pathname === "/api/files/config" && request.method === "PATCH") {
      saved.push(await request.json() as Partial<FileBrowserConfig>);
      if (refuseSave) return Response.json({ error: refuseSave }, { status: 400 });
      return Response.json({ ok: true });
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

  await store().addBookmark("/etc");
  expect(store().fileBrowserConfig.bookmarks).toEqual([{ name: "a", path: "/srv/a" }]);
  const errors = useToastStore.getState().toasts.filter(t => t.type === "error");
  expect(errors.map(t => t.message)).toEqual([
    'Failed to save file browser settings: Bookmark path "/etc" is outside the allowed root',
  ]);
});
