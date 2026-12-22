import { Elysia, t, status } from "elysia";
import { stat } from "node:fs/promises";
import { basename, extname, isAbsolute, resolve } from "node:path";
import { authGuard } from "./authGuard";
import { config } from "../config";
import { resolveWithin } from "../lib/path-guard";
import { decodeM3u, parseM3u } from "../lib/m3u";
import {
  MAX_PLAYLIST_TRACKS, MusicPlaylistStore, PlaylistLimitError, PlaylistNameTakenError,
} from "../stores/music-playlist-store";
import type { PlaylistWithPaths } from "../stores/music-playlist-store";

const errorSchema = t.Object({ error: t.String() });

/** A track as the player gets it: the path, and whether it can be played now. */
const trackSchema = t.Object({
  path:      t.String(),
  /** False when the file is gone, is not a file, or lies outside the files root. */
  available: t.Boolean(),
});

const summarySchema = t.Object({
  id:         t.Integer(),
  name:       t.String(),
  trackCount: t.Integer(),
  createdAt:  t.String({ format: "date-time" }),
  updatedAt:  t.String({ format: "date-time" }),
});

const playlistSchema = t.Object({
  id:         t.Integer(),
  name:       t.String(),
  trackCount: t.Integer(),
  createdAt:  t.String({ format: "date-time" }),
  updatedAt:  t.String({ format: "date-time" }),
  tracks:     t.Array(trackSchema),
});

type PlaylistView = typeof playlistSchema.static;

const nameSchema  = t.String({ minLength: 1, maxLength: 100 });
const pathsSchema = t.Array(t.String({ minLength: 1, maxLength: 4096 }), { maxItems: MAX_PLAYLIST_TRACKS });
const idParams    = t.Object({ id: t.String({ pattern: "^[0-9]{1,15}$" }) });

/** Largest playlist file read: far beyond any real one, small enough to hold in memory. */
const MAX_M3U_BYTES = 4 * 1024 * 1024;

// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * Whether `path` can be played: it passes the files root's guard (through every symlink, as
 * a download would) and is a file. Never throws: a track that cannot be played is shown as
 * unavailable, not turned into an error for the whole playlist.
 */
async function available(path: string): Promise<boolean> {
  try {
    const resolved = resolveWithin(path, config.filesRoot);
    return (await stat(resolved)).isFile();
  } catch {
    return false;
  }
}

async function toView(p: PlaylistWithPaths): Promise<PlaylistView> {
  return {
    id: p.id, name: p.name, trackCount: p.trackCount,
    createdAt: p.createdAt.toISOString(), updatedAt: p.updatedAt.toISOString(),
    tracks: await Promise.all(p.paths.map(async path => ({ path, available: await available(path) }))),
  };
}

/** The trimmed name, or an error message for one that cannot be used. */
function checkName(raw: string): { name: string } | { error: string } {
  const name = raw.trim();
  if (name.length === 0) return { error: "Name is required" };
  if (CONTROL_CHARS.test(name)) return { error: "Name must not contain control characters" };
  return { name };
}

/**
 * Track paths as stored: absolute and normalised. A path is not checked against the files
 * root here; it is checked each time it is read or played, so a playlist outlives a file
 * moved away and back, or a root that changes. Null when one is not an absolute path.
 */
function checkPaths(paths: readonly string[]): string[] | null {
  const out: string[] = [];
  for (const p of paths) {
    if (!isAbsolute(p) || p.includes("\0")) return null;
    out.push(resolve(p));
  }
  return out;
}

/**
 * Music Player playlists, per user.
 *
 * Routes — all under /api/music, browser session or a `full` API key (track paths name files
 * under the files root, which only `full` keys may see; see lib/api-key-scope):
 *   GET    /playlists              → summaries, by name
 *   POST   /playlists              → create { name, paths }
 *   GET    /playlists/:id          → one playlist with its tracks and their availability
 *   PATCH  /playlists/:id          → rename and/or replace the tracks
 *   POST   /playlists/:id/tracks   → append tracks
 *   DELETE /playlists/:id
 *   GET    /m3u?path=              → the tracks of an .m3u/.m3u8 file under the files root
 *
 * Every playlist route finds only the caller's own playlists: another user's id answers 404,
 * exactly as one that does not exist.
 */
export function musicPlugin(jwtSecret: string) {
  return new Elysia({ prefix: "/api/music" })
    .use(authGuard(jwtSecret))

    .get("/playlists", ({ user }) => ({
      playlists: MusicPlaylistStore.list(Number(user.sub)).map(p => ({
        ...p, createdAt: p.createdAt.toISOString(), updatedAt: p.updatedAt.toISOString(),
      })),
    }), {
      response: { 200: t.Object({ playlists: t.Array(summarySchema) }) },
    })

    .post("/playlists", async ({ user, body }) => {
      const checked = checkName(body.name);
      if ("error" in checked) return status(422, checked);
      const paths = checkPaths(body.paths);
      if (!paths) return status(422, { error: "Track paths must be absolute" });
      try {
        return status(201, await toView(MusicPlaylistStore.create(Number(user.sub), checked.name, paths)));
      } catch (err) {
        if (err instanceof PlaylistNameTakenError) return status(409, { error: err.message });
        if (err instanceof PlaylistLimitError) return status(422, { error: err.message });
        throw err;
      }
    }, {
      body: t.Object({ name: nameSchema, paths: pathsSchema }),
      response: { 201: playlistSchema, 409: errorSchema, 422: errorSchema },
    })

    .get("/playlists/:id", async ({ user, params }) => {
      const found = MusicPlaylistStore.get(Number(user.sub), Number(params.id));
      if (!found) return status(404, { error: "Playlist not found" });
      return toView(found);
    }, {
      params: idParams,
      response: { 200: playlistSchema, 404: errorSchema },
    })

    .patch("/playlists/:id", async ({ user, params, body }) => {
      const change: { name?: string; paths?: string[] } = {};
      if (body.name !== undefined) {
        const checked = checkName(body.name);
        if ("error" in checked) return status(422, checked);
        change.name = checked.name;
      }
      if (body.paths !== undefined) {
        const paths = checkPaths(body.paths);
        if (!paths) return status(422, { error: "Track paths must be absolute" });
        change.paths = paths;
      }
      try {
        const updated = MusicPlaylistStore.update(Number(user.sub), Number(params.id), change);
        if (!updated) return status(404, { error: "Playlist not found" });
        return toView(updated);
      } catch (err) {
        if (err instanceof PlaylistNameTakenError) return status(409, { error: err.message });
        if (err instanceof PlaylistLimitError) return status(422, { error: err.message });
        throw err;
      }
    }, {
      params: idParams,
      body: t.Object({ name: t.Optional(nameSchema), paths: t.Optional(pathsSchema) }),
      response: { 200: playlistSchema, 404: errorSchema, 409: errorSchema, 422: errorSchema },
    })

    .post("/playlists/:id/tracks", async ({ user, params, body }) => {
      const paths = checkPaths(body.paths);
      if (!paths) return status(422, { error: "Track paths must be absolute" });
      try {
        const updated = MusicPlaylistStore.append(Number(user.sub), Number(params.id), paths);
        if (!updated) return status(404, { error: "Playlist not found" });
        return toView(updated);
      } catch (err) {
        if (err instanceof PlaylistLimitError) return status(422, { error: err.message });
        throw err;
      }
    }, {
      params: idParams,
      body: t.Object({ paths: t.Array(t.String({ minLength: 1, maxLength: 4096 }), { minItems: 1, maxItems: MAX_PLAYLIST_TRACKS }) }),
      response: { 200: playlistSchema, 404: errorSchema, 422: errorSchema },
    })

    .delete("/playlists/:id", ({ user, params }) => {
      if (!MusicPlaylistStore.delete(Number(user.sub), Number(params.id))) {
        return status(404, { error: "Playlist not found" });
      }
      return { ok: true as const };
    }, {
      params: idParams,
      response: { 200: t.Object({ ok: t.Literal(true) }), 404: errorSchema },
    })

    .get("/m3u", async ({ query }) => {
      let resolved: string;
      try { resolved = resolveWithin(query.path, config.filesRoot); } catch {
        return status(403, { error: "Access denied" });
      }
      const ext = extname(resolved).toLowerCase();
      if (ext !== ".m3u" && ext !== ".m3u8") return status(422, { error: "Not an .m3u or .m3u8 playlist" });
      const file = Bun.file(resolved);
      if (!(await file.exists())) return status(404, { error: "Not found" });
      if (file.size > MAX_M3U_BYTES) return status(413, { error: "Playlist file is too large" });

      const entries = parseM3u(decodeM3u(new Uint8Array(await file.arrayBuffer())), resolved);
      return {
        name: basename(resolved, extname(resolved)),
        tracks: await Promise.all(entries.slice(0, MAX_PLAYLIST_TRACKS).map(async e => ({
          path: e.path, title: e.title, available: await available(e.path),
        }))),
      };
    }, {
      query: t.Object({ path: t.String({ minLength: 1 }) }),
      response: {
        200: t.Object({
          name:   t.String(),
          tracks: t.Array(t.Object({ path: t.String(), title: t.Union([t.String(), t.Null()]), available: t.Boolean() })),
        }),
        403: errorSchema, 404: errorSchema, 413: errorSchema, 422: errorSchema,
      },
    });
}
