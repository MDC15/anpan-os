import { test, expect, describe, beforeAll, afterAll, afterEach, spyOn } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { eq, inArray } from "drizzle-orm";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { db } from "../src/db";
import { musicPlaylistItems, musicPlaylists, users } from "../src/db/schema";
import { embeddedMigrations } from "../src/db/migrations-embedded";
import { UserStore } from "../src/stores/user-store";
import { MAX_PLAYLIST_TRACKS } from "../src/stores/music-playlist-store";
import { TEST_JWT, extractCookie } from "./helpers";

/**
 * Music Player playlists: per-user CRUD under /api/music, tracks checked against the files
 * root on every read, and .m3u files read into tracks. Two users of their own, so one never
 * sees the other's playlists, whatever the id.
 */

const app = createApp(TEST_JWT);
const password = "music-password-1";
const userIds: number[] = [];
let alice: string;
let bob: string;
let root: string;

function request(path: string, init: RequestInit = {}) {
  return app.handle(new Request(`http://localhost${path}`, init));
}

function send(cookie: string, method: string, path: string, body?: unknown) {
  return request(path, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function signIn(): Promise<string> {
  const username = `music-${crypto.randomUUID().slice(0, 8)}`;
  userIds.push((await UserStore.create(username, password)).id);
  const res = await request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  return extractCookie(res).cookie;
}

interface PlaylistView {
  id: number; name: string; trackCount: number;
  tracks: { path: string; available: boolean }[];
}

beforeAll(async () => {
  alice = await signIn();
  bob = await signIn();
  root = mkdtempSync(join(tmpdir(), "anpan-music-"));
  mkdirSync(join(root, "Album"));
  await Bun.write(join(root, "Album", "01 One.mp3"), "a");
  await Bun.write(join(root, "Album", "02 Two.flac"), "b");
});

afterAll(async () => {
  const ids = (await db.select({ id: musicPlaylists.id }).from(musicPlaylists)
    .where(inArray(musicPlaylists.userId, userIds))).map(r => r.id);
  if (ids.length) await db.delete(musicPlaylistItems).where(inArray(musicPlaylistItems.playlistId, ids));
  await db.delete(musicPlaylists).where(inArray(musicPlaylists.userId, userIds));
  for (const id of userIds) await db.delete(users).where(eq(users.id, id));
  rmSync(root, { recursive: true, force: true });
});

let rootSpy: ReturnType<typeof spyOn> | null = null;
afterEach(() => { rootSpy?.mockRestore(); rootSpy = null; });

/** Narrow files.root to `dir` for one test. */
function filesRoot(dir: string): void {
  rootSpy = spyOn(config, "filesRoot", "get").mockReturnValue(dir);
}

describe("migration", () => {
  test("a fresh database gets both tables from the migrations", async () => {
    const sqlite = new Database(":memory:");
    await migrate(drizzle(sqlite), { migrationsFolder: "./drizzle" });
    const cols = (table: string) =>
      (sqlite.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name).sort();
    expect(cols("music_playlists")).toEqual(["created_at", "id", "name", "updated_at", "user_id"]);
    expect(cols("music_playlist_items")).toEqual(["path", "playlist_id", "position"]);
    const indexes = (sqlite.query("PRAGMA index_list(music_playlists)").all() as { name: string; unique: number }[]);
    expect(indexes.some(i => i.name === "music_playlists_user_name" && i.unique === 1)).toBe(true);
    sqlite.close();
  });

  test("the binary's embedded manifest carries the playlist migration", async () => {
    const journal = JSON.parse(embeddedMigrations.journal) as { entries: { tag: string }[] };
    const onDisk = await Bun.file("drizzle/meta/_journal.json").json() as { entries: { tag: string }[] };
    expect(journal.entries.map(e => e.tag)).toEqual(onDisk.entries.map(e => e.tag));
    const sql = Object.entries(embeddedMigrations.files).find(([, text]) => text.includes("CREATE TABLE `music_playlists`"));
    expect(sql).toBeDefined();
    expect(sql![1]).toContain("CREATE TABLE `music_playlist_items`");
  });
});

describe("playlist CRUD", () => {
  test("create, list, read, rename, replace, append, delete", async () => {
    const one = join(root, "Album", "01 One.mp3");
    const two = join(root, "Album", "02 Two.flac");

    const created = await send(alice, "POST", "/api/music/playlists", { name: "  Morning  ", paths: [one, `${root}//Album/02 Two.flac`] });
    expect(created.status).toBe(201);
    const p = await created.json() as PlaylistView;
    expect(p.name).toBe("Morning");
    // Stored normalised.
    expect(p.tracks).toEqual([{ path: one, available: true }, { path: two, available: true }]);

    const list = await (await send(alice, "GET", "/api/music/playlists")).json() as { playlists: { id: number; name: string; trackCount: number }[] };
    expect(list.playlists.find(x => x.id === p.id)).toMatchObject({ name: "Morning", trackCount: 2 });

    const renamed = await send(alice, "PATCH", `/api/music/playlists/${p.id}`, { name: "Evening", paths: [two] });
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toMatchObject({ name: "Evening", trackCount: 1, tracks: [{ path: two }] });

    const appended = await send(alice, "POST", `/api/music/playlists/${p.id}/tracks`, { paths: [one, one] });
    expect(appended.status).toBe(200);
    expect(((await appended.json()) as PlaylistView).tracks.map(t => t.path)).toEqual([two, one, one]);

    const read = await (await send(alice, "GET", `/api/music/playlists/${p.id}`)).json() as PlaylistView;
    expect(read.tracks.map(t => t.path)).toEqual([two, one, one]);

    expect((await send(alice, "DELETE", `/api/music/playlists/${p.id}`)).status).toBe(200);
    expect((await send(alice, "GET", `/api/music/playlists/${p.id}`)).status).toBe(404);
    // Its tracks go with it, though foreign keys are not enforced here.
    expect(await db.select().from(musicPlaylistItems).where(eq(musicPlaylistItems.playlistId, p.id))).toEqual([]);
  });

  test("names are unique per user, case aside, and must not be blank", async () => {
    const a = await send(alice, "POST", "/api/music/playlists", { name: "Road Trip", paths: [] });
    expect(a.status).toBe(201);
    expect((await send(alice, "POST", "/api/music/playlists", { name: "road trip", paths: [] })).status).toBe(409);
    expect((await send(alice, "POST", "/api/music/playlists", { name: "   ", paths: [] })).status).toBe(422);
    // Another user may use the same name.
    expect((await send(bob, "POST", "/api/music/playlists", { name: "Road Trip", paths: [] })).status).toBe(201);

    const b = await send(alice, "POST", "/api/music/playlists", { name: "Other", paths: [] });
    const other = await b.json() as PlaylistView;
    expect((await send(alice, "PATCH", `/api/music/playlists/${other.id}`, { name: "ROAD TRIP" })).status).toBe(409);
    // Renaming to its own name in another case is not a clash with itself.
    expect((await send(alice, "PATCH", `/api/music/playlists/${other.id}`, { name: "OTHER" })).status).toBe(200);
  });

  test("case is folded for accented letters too, on create and on rename", async () => {
    expect((await send(alice, "POST", "/api/music/playlists", { name: "Été", paths: [] })).status).toBe(201);
    expect((await send(alice, "POST", "/api/music/playlists", { name: "été", paths: [] })).status).toBe(409);
    const b = await (await send(alice, "POST", "/api/music/playlists", { name: "Hiver", paths: [] })).json() as PlaylistView;
    expect((await send(alice, "PATCH", `/api/music/playlists/${b.id}`, { name: "ÉTÉ" })).status).toBe(409);
    expect((await send(alice, "PATCH", `/api/music/playlists/${b.id}`, { name: "HIVER" })).status).toBe(200);
  });

  test("relative or NUL-bearing track paths are refused", async () => {
    expect((await send(alice, "POST", "/api/music/playlists", { name: "Rel", paths: ["Album/01 One.mp3"] })).status).toBe(422);
    expect((await send(alice, "POST", "/api/music/playlists", { name: "Nul", paths: ["/a\0b"] })).status).toBe(422);
  });

  test("a playlist past the track limit is refused", async () => {
    const paths = Array.from({ length: MAX_PLAYLIST_TRACKS + 1 }, (_, i) => `/m/${i}.mp3`);
    expect((await send(alice, "POST", "/api/music/playlists", { name: "Huge", paths })).status).toBe(422);
  });

  test("a malformed id is refused, not looked up", async () => {
    expect((await send(alice, "GET", "/api/music/playlists/abc")).status).toBe(422);
  });

  test("without a session every route answers 401", async () => {
    expect((await request("/api/music/playlists")).status).toBe(401);
    expect((await request("/api/music/m3u?path=/x.m3u")).status).toBe(401);
  });
});

describe("per-user isolation", () => {
  test("another user's playlist is not found by id, for any method", async () => {
    const res = await send(alice, "POST", "/api/music/playlists", { name: "Private", paths: ["/m/secret.mp3"] });
    const mine = await res.json() as PlaylistView;

    const theirs = await (await send(bob, "GET", "/api/music/playlists")).json() as { playlists: { id: number }[] };
    expect(theirs.playlists.some(p => p.id === mine.id)).toBe(false);

    expect((await send(bob, "GET", `/api/music/playlists/${mine.id}`)).status).toBe(404);
    expect((await send(bob, "PATCH", `/api/music/playlists/${mine.id}`, { name: "Taken" })).status).toBe(404);
    expect((await send(bob, "POST", `/api/music/playlists/${mine.id}/tracks`, { paths: ["/x.mp3"] })).status).toBe(404);
    expect((await send(bob, "DELETE", `/api/music/playlists/${mine.id}`)).status).toBe(404);

    // Untouched.
    const still = await (await send(alice, "GET", `/api/music/playlists/${mine.id}`)).json() as PlaylistView;
    expect(still).toMatchObject({ name: "Private", tracks: [{ path: "/m/secret.mp3" }] });
  });
});

describe("track availability", () => {
  test("a missing file, a folder and a path outside the files root are unavailable, not errors", async () => {
    const inside = join(root, "Album", "01 One.mp3");
    const outsideDir = mkdtempSync(join(tmpdir(), "anpan-music-out-"));
    try {
      const outside = join(outsideDir, "elsewhere.mp3");
      await Bun.write(outside, "x");
      // A link inside the root to a file outside it: the guard follows it and refuses.
      symlinkSync(outside, join(root, "link.mp3"));
      filesRoot(root);

      const res = await send(alice, "POST", "/api/music/playlists", {
        name: "Mixed",
        paths: [inside, join(root, "gone.mp3"), join(root, "Album"), outside, join(root, "link.mp3")],
      });
      expect(res.status).toBe(201);
      expect(((await res.json()) as PlaylistView).tracks.map(t => t.available)).toEqual([true, false, false, false, false]);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
      rmSync(join(root, "link.mp3"), { force: true });
    }
  });
});

describe("m3u", () => {
  test("relative entries resolve against the playlist's folder; titles and availability come along", async () => {
    const m3u = join(root, "Album", "mix.m3u8");
    await Bun.write(m3u, [
      "#EXTM3U",
      "#EXTINF:123,Artist - One",
      "01 One.mp3",
      "../Album/02 Two.flac",
      "http://radio.example/stream",
      "missing.mp3",
      "",
    ].join("\n"));
    const res = await send(alice, "GET", `/api/music/m3u?path=${encodeURIComponent(m3u)}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      name: "mix",
      tracks: [
        { path: join(root, "Album", "01 One.mp3"), title: "Artist - One", available: true },
        { path: join(root, "Album", "02 Two.flac"), title: null, available: true },
        { path: join(root, "Album", "missing.mp3"), title: null, available: false },
      ],
    });
  });

  test("a playlist file outside the files root is refused; another extension is not read", async () => {
    filesRoot(join(root, "Album"));
    await Bun.write(join(root, "out.m3u"), "x.mp3\n");
    expect((await send(alice, "GET", `/api/music/m3u?path=${encodeURIComponent(join(root, "out.m3u"))}`)).status).toBe(403);
    expect((await send(alice, "GET", `/api/music/m3u?path=${encodeURIComponent(join(root, "Album", "01 One.mp3"))}`)).status).toBe(422);
  });
});
