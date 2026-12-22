import { test, expect, beforeAll, afterAll, afterEach, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestClient, errMsg, loginAs } from "./helpers";
import { config } from "../src/config";
import { SettingsStore } from "../src/stores/settings-store";

/**
 * PATCH /api/files/config saves the bookmark list whole. A new bookmark must lie within
 * files.root; one already stored is not checked again, so that once files.root narrows
 * (or a folder goes) and several stored bookmarks no longer resolve, each can still be
 * removed on its own.
 */

let cookie: string;
let root: string;
let savedBookmarks: string | null;
let restoreRoot: (() => void) | null = null;

beforeAll(async () => {
  cookie = await loginAs();
  root = mkdtempSync(join(tmpdir(), "anpan-files-config-"));
  savedBookmarks = await SettingsStore.get("files_bookmarks");
});
afterAll(async () => {
  rmSync(root, { recursive: true, force: true });
  await SettingsStore.set("files_bookmarks", savedBookmarks ?? "[]");
});
afterEach(() => { restoreRoot?.(); restoreRoot = null; });

type Bookmark = { name: string; path: string };

async function patchBookmarks(bookmarks: Bookmark[]): Promise<{ status: number; error?: string }> {
  const files = createTestClient().api.files as unknown as {
    config: { patch: (b: unknown, o: unknown) => Promise<{ error: { value: unknown } | null; status: number }> };
  };
  const { error, status } = await files.config.patch({ bookmarks }, { headers: { cookie } });
  return error ? { status, error: errMsg(error.value) } : { status };
}

const stored = async (): Promise<Bookmark[]> => JSON.parse(await SettingsStore.get("files_bookmarks") ?? "[]") as Bookmark[];

test("stored bookmarks that no longer resolve can be removed one at a time", async () => {
  const inside  = join(root, "inside");
  const outside = join(root, "outside");
  mkdirSync(join(inside, "keep"), { recursive: true });
  mkdirSync(join(outside, "a"), { recursive: true });
  mkdirSync(join(outside, "b"), { recursive: true });
  const keep = { name: "keep", path: join(inside, "keep") };
  const a    = { name: "a",    path: join(outside, "a") };
  const b    = { name: "b",    path: join(outside, "b") };
  // Bookmarked while files.root still covered them; then files.root narrows to `inside`.
  await SettingsStore.set("files_bookmarks", JSON.stringify([keep, a, b]));
  const spy = spyOn(config, "filesRoot", "get").mockReturnValue(inside);
  restoreRoot = () => spy.mockRestore();

  expect(await patchBookmarks([keep, b])).toEqual({ status: 200 });
  expect(await stored()).toEqual([keep, b]);
  // Renaming a stored one is not a new path either.
  expect(await patchBookmarks([keep, { name: "B", path: b.path }])).toEqual({ status: 200 });
  expect(await patchBookmarks([keep])).toEqual({ status: 200 });
  expect(await stored()).toEqual([keep]);
});

test("a new bookmark outside files.root is still refused, and nothing is saved", async () => {
  const inside  = join(root, "inside2");
  const outside = join(root, "outside2");
  mkdirSync(join(inside, "ok"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  const ok = { name: "ok", path: join(inside, "ok") };
  await SettingsStore.set("files_bookmarks", JSON.stringify([ok]));
  const spy = spyOn(config, "filesRoot", "get").mockReturnValue(inside);
  restoreRoot = () => spy.mockRestore();

  const answer = await patchBookmarks([ok, { name: "out", path: outside }]);
  expect(answer.status).toBe(400);
  expect(answer.error).toContain("outside the allowed root");
  expect(await stored()).toEqual([ok]);

  const added = { name: "sub", path: inside };
  expect(await patchBookmarks([ok, added])).toEqual({ status: 200 });
  expect(await stored()).toEqual([ok, added]);
});

test("bookmarks that cannot be read fail the read instead of reading as none", async () => {
  const real = SettingsStore.get.bind(SettingsStore);
  const spy = spyOn(SettingsStore, "get").mockImplementation(async (key: string) => {
    if (key === "files_bookmarks") throw new Error("database is locked");
    return real(key);
  });
  restoreRoot = () => spy.mockRestore();

  const files = createTestClient().api.files as unknown as {
    config: { get: (o: unknown) => Promise<{ data: unknown; status: number }> };
  };
  const { data, status } = await files.config.get({ headers: { cookie } });
  expect(status).toBe(500);
  expect(data).toBeNull();
});

test("a refused save writes none of its settings", async () => {
  const inside  = join(root, "inside3");
  const outside = join(root, "outside3");
  mkdirSync(inside, { recursive: true });
  mkdirSync(outside, { recursive: true });
  await SettingsStore.set("files_bookmarks", "[]");
  const before = await SettingsStore.get("files_start_path");
  const spy = spyOn(config, "filesRoot", "get").mockReturnValue(inside);
  restoreRoot = () => spy.mockRestore();

  const files = createTestClient().api.files as unknown as {
    config: { patch: (b: unknown, o: unknown) => Promise<{ status: number }> };
  };
  const { status } = await files.config.patch(
    { startPath: inside, bookmarks: [{ name: "out", path: outside }] }, { headers: { cookie } });
  expect(status).toBe(400);
  expect(await SettingsStore.get("files_start_path")).toBe(before);
});

type Answer = Promise<{ data: unknown; error: { value: unknown } | null; status: number }>;
function bookmarkApi() {
  return (createTestClient().api.files as unknown as { config: {
    patch: (b: unknown, o: unknown) => Answer;
    bookmarks: {
      post:   (b: Bookmark, o: unknown) => Answer;
      patch:  (b: Bookmark, o: unknown) => Answer;
      delete: (b: undefined, o: unknown) => Answer;
    };
  } }).config;
}

test("one bookmark is added, renamed and removed, leaving the rest of the stored list", async () => {
  const inside  = join(root, "inside4");
  const outside = join(root, "outside4");
  mkdirSync(join(inside, "new"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  // One that no longer resolves must not stand in the way.
  const gone  = { name: "gone", path: outside };
  const added = { name: "new", path: join(inside, "new") };
  await SettingsStore.set("files_bookmarks", JSON.stringify([gone]));
  const spy = spyOn(config, "filesRoot", "get").mockReturnValue(inside);
  restoreRoot = () => spy.mockRestore();
  const api = bookmarkApi();
  const auth = { headers: { cookie } };

  expect((await api.bookmarks.post(added, auth)).data).toEqual({ bookmarks: [gone, added] });
  const refused = await api.bookmarks.post({ name: "x", path: join(outside, "x") }, auth);
  expect(refused.status).toBe(400);
  expect(errMsg(refused.error?.value)).toContain("outside the allowed root");

  await api.bookmarks.patch({ ...added, name: "New" }, auth);
  expect(await stored()).toEqual([gone, { ...added, name: "New" }]);
  await api.bookmarks.delete(undefined, { ...auth, query: { path: gone.path } });
  expect(await stored()).toEqual([{ ...added, name: "New" }]);
});

test("a list of allowed paths replaces one that cannot be read", async () => {
  await SettingsStore.set("files_bookmarks", "[]");
  const real = SettingsStore.get.bind(SettingsStore);
  const spy = spyOn(SettingsStore, "get").mockImplementation(async (key: string) => {
    if (key === "files_bookmarks") throw new Error("database is locked");
    return real(key);
  });
  restoreRoot = () => spy.mockRestore();

  const list = [{ name: "root", path: root }];
  const { status } = await bookmarkApi().patch({ bookmarks: list }, { headers: { cookie } });
  expect(status).toBe(200);
  spy.mockRestore();
  expect(await stored()).toEqual(list);
});

test("a stored bookmark with an empty path can be renamed and removed, not added", async () => {
  await SettingsStore.set("files_bookmarks", JSON.stringify([{ name: "legacy", path: "" }]));
  const api = bookmarkApi();
  const auth = { headers: { cookie } };

  expect((await api.bookmarks.post({ name: "x", path: "" }, auth)).status).toBe(422);
  expect((await api.bookmarks.patch({ name: "Legacy", path: "" }, auth)).status).toBe(200);
  expect(await stored()).toEqual([{ name: "Legacy", path: "" }]);
  expect((await api.bookmarks.delete(undefined, { ...auth, query: { path: "" } })).status).toBe(200);
  expect(await stored()).toEqual([]);
});


test("GET /api/files/home names the root, so the address bar can tell which folders open", async () => {
  const spy = spyOn(config, "filesRoot", "get").mockReturnValue(`${root}/`);
  restoreRoot = () => spy.mockRestore();
  const files = createTestClient().api.files as unknown as {
    home: { get: (o: unknown) => Promise<{ data: { path: string; root: string } | null }> };
  };
  const { data } = await files.home.get({ headers: { cookie } });
  // Resolved, so the trailing slash in the config does not reach the client.
  expect(data?.root).toBe(root);
});

test("GET /api/files/home falls back to the root as one absolute path, even when the configured root is relative", async () => {
  // A relative root, and a home folder that is not under it.
  const spy = spyOn(config, "filesRoot", "get").mockReturnValue("src");
  restoreRoot = () => spy.mockRestore();
  const files = createTestClient().api.files as unknown as {
    home: { get: (o: unknown) => Promise<{ data: { path: string; root: string } | null }> };
  };
  const { data } = await files.home.get({ headers: { cookie } });
  expect(data?.path).toBe(data?.root);
  expect(data?.root?.startsWith("/")).toBe(true);
});

test("GET /api/files/list keeps a trailing space in the folder name, so \"team \" is not \"team\"", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const spy = spyOn(config, "filesRoot", "get").mockReturnValue(root);
  restoreRoot = () => spy.mockRestore();
  mkdirSync(join(root, "team"), { recursive: true });
  mkdirSync(join(root, "team "), { recursive: true });
  writeFileSync(join(root, "team", "plain.txt"), "a");
  writeFileSync(join(root, "team ", "spaced.txt"), "b");
  const files = createTestClient().api.files as unknown as {
    list: { get: (o: unknown) => Promise<{ data: { name: string }[] | null }> };
  };
  const spaced = await files.list.get({ query: { path: join(root, "team ") }, headers: { cookie } });
  expect(spaced.data?.map(e => e.name)).toEqual(["spaced.txt"]);
  const plain = await files.list.get({ query: { path: join(root, "team") }, headers: { cookie } });
  expect(plain.data?.map(e => e.name)).toEqual(["plain.txt"]);
});
