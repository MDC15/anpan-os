import { and, asc, count, eq, sql } from "drizzle-orm";
import { db } from "../db/index";
import { musicPlaylistItems, musicPlaylists } from "../db/schema";
import type { MusicPlaylistRow } from "../db/schema";

/** Most tracks one playlist may hold: a large library's worth, small enough to send whole. */
export const MAX_PLAYLIST_TRACKS = 5000;
/** Most playlists one user may keep. */
export const MAX_PLAYLISTS_PER_USER = 500;

/** A playlist as listed: no tracks, only how many. */
export interface PlaylistSummary {
  id:         number;
  name:       string;
  trackCount: number;
  createdAt:  Date;
  updatedAt:  Date;
}

/** A playlist with its track paths, in order. */
export interface PlaylistWithPaths extends PlaylistSummary {
  paths: string[];
}

/** Raised when the user already has a playlist of that name (case aside). */
export class PlaylistNameTakenError extends Error {
  constructor(name: string) { super(`A playlist named "${name}" already exists`); }
}

/** Raised when a write would take a playlist, or a user's playlists, past their limit. */
export class PlaylistLimitError extends Error {}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * A name as compared for uniqueness: composed, and lower-cased by Unicode rules. SQLite's own
 * lower() only knows ASCII, so "Été" and "été" would pass as different names.
 */
const fold = (name: string): string => name.normalize("NFC").toLocaleLowerCase("en");

/** Whether `userId` has another playlist (not `exceptId`) whose name matches, case aside. */
function nameTaken(tx: Tx, userId: number, name: string, exceptId?: number): boolean {
  const wanted = fold(name);
  // A user keeps at most MAX_PLAYLISTS_PER_USER of them, so comparing here is cheap.
  return tx.select({ id: musicPlaylists.id, name: musicPlaylists.name }).from(musicPlaylists)
    .where(eq(musicPlaylists.userId, userId))
    .all()
    .some(row => row.id !== exceptId && fold(row.name) === wanted);
}

/** Replace a playlist's tracks with `paths`, in that order. */
function writeItems(tx: Tx, playlistId: number, paths: readonly string[]): void {
  tx.delete(musicPlaylistItems).where(eq(musicPlaylistItems.playlistId, playlistId)).run();
  // Chunked: SQLite caps the bound parameters of one statement, and each row takes three.
  for (let i = 0; i < paths.length; i += 300) {
    const rows = paths.slice(i, i + 300).map((path, j) => ({ playlistId, position: i + j, path }));
    tx.insert(musicPlaylistItems).values(rows).run();
  }
}

function pathsOf(tx: Tx, playlistId: number): string[] {
  return tx.select({ path: musicPlaylistItems.path }).from(musicPlaylistItems)
    .where(eq(musicPlaylistItems.playlistId, playlistId))
    .orderBy(asc(musicPlaylistItems.position))
    .all()
    .map(r => r.path);
}

function withPaths(row: MusicPlaylistRow, paths: string[]): PlaylistWithPaths {
  return {
    id: row.id, name: row.name, trackCount: paths.length,
    createdAt: row.createdAt, updatedAt: row.updatedAt, paths,
  };
}

/**
 * Saved music playlists, always scoped to one user: every method takes the user's id and
 * finds nothing of anyone else's, so a route cannot reach another user's playlist by id.
 *
 * Writes run in one synchronous transaction each, so the name check and the write cannot be
 * split by a second request. Tracks are deleted by hand with their playlist: this database
 * runs without `PRAGMA foreign_keys`, so the schema's ON DELETE CASCADE does nothing.
 */
export class MusicPlaylistStore {
  /** The user's playlists, by name. */
  static list(userId: number): PlaylistSummary[] {
    return db.select({
      id:         musicPlaylists.id,
      name:       musicPlaylists.name,
      createdAt:  musicPlaylists.createdAt,
      updatedAt:  musicPlaylists.updatedAt,
      trackCount: sql<number>`(SELECT count(*) FROM ${musicPlaylistItems} WHERE ${musicPlaylistItems.playlistId} = ${musicPlaylists.id})`,
    })
      .from(musicPlaylists)
      .where(eq(musicPlaylists.userId, userId))
      .orderBy(sql`lower(${musicPlaylists.name})`)
      .all();
  }

  /** One of the user's playlists with its tracks, or null when it is not theirs or is gone. */
  static get(userId: number, id: number): PlaylistWithPaths | null {
    return db.transaction(tx => {
      const row = tx.select().from(musicPlaylists)
        .where(and(eq(musicPlaylists.id, id), eq(musicPlaylists.userId, userId))).get();
      return row ? withPaths(row, pathsOf(tx, row.id)) : null;
    });
  }

  /** Create a playlist. Throws {@link PlaylistNameTakenError} or {@link PlaylistLimitError}. */
  static create(userId: number, name: string, paths: readonly string[]): PlaylistWithPaths {
    if (paths.length > MAX_PLAYLIST_TRACKS) throw new PlaylistLimitError(`A playlist holds at most ${MAX_PLAYLIST_TRACKS} tracks`);
    return db.transaction(tx => {
      const held = tx.select({ n: count() }).from(musicPlaylists).where(eq(musicPlaylists.userId, userId)).get();
      if ((held?.n ?? 0) >= MAX_PLAYLISTS_PER_USER) {
        throw new PlaylistLimitError(`At most ${MAX_PLAYLISTS_PER_USER} playlists — delete one first`);
      }
      if (nameTaken(tx, userId, name)) throw new PlaylistNameTakenError(name);
      const row = tx.insert(musicPlaylists).values({ userId, name }).returning().get();
      if (!row) throw new Error("Failed to create playlist");
      writeItems(tx, row.id, paths);
      return withPaths(row, [...paths]);
    });
  }

  /**
   * Rename a playlist and/or replace its tracks. Null when it is not the user's.
   * Throws {@link PlaylistNameTakenError} or {@link PlaylistLimitError}.
   */
  static update(userId: number, id: number, change: { name?: string; paths?: readonly string[] }): PlaylistWithPaths | null {
    if (change.paths && change.paths.length > MAX_PLAYLIST_TRACKS) {
      throw new PlaylistLimitError(`A playlist holds at most ${MAX_PLAYLIST_TRACKS} tracks`);
    }
    return db.transaction(tx => {
      const owned = tx.select({ id: musicPlaylists.id }).from(musicPlaylists)
        .where(and(eq(musicPlaylists.id, id), eq(musicPlaylists.userId, userId))).get();
      if (!owned) return null;
      if (change.name !== undefined && nameTaken(tx, userId, change.name, id)) {
        throw new PlaylistNameTakenError(change.name);
      }
      if (change.paths) writeItems(tx, id, change.paths);
      const row = tx.update(musicPlaylists)
        .set({ ...(change.name !== undefined ? { name: change.name } : {}), updatedAt: new Date() })
        .where(eq(musicPlaylists.id, id)).returning().get();
      if (!row) return null;
      return withPaths(row, pathsOf(tx, id));
    });
  }

  /** Add `paths` to the end of a playlist. Null when it is not the user's. */
  static append(userId: number, id: number, paths: readonly string[]): PlaylistWithPaths | null {
    return db.transaction(tx => {
      const owned = tx.select({ id: musicPlaylists.id }).from(musicPlaylists)
        .where(and(eq(musicPlaylists.id, id), eq(musicPlaylists.userId, userId))).get();
      if (!owned) return null;
      const current = pathsOf(tx, id);
      const next = [...current, ...paths];
      if (next.length > MAX_PLAYLIST_TRACKS) {
        throw new PlaylistLimitError(`A playlist holds at most ${MAX_PLAYLIST_TRACKS} tracks`);
      }
      // Appended rows only: the existing ones keep their positions.
      for (let i = 0; i < paths.length; i += 300) {
        const rows = paths.slice(i, i + 300).map((path, j) => ({ playlistId: id, position: current.length + i + j, path }));
        tx.insert(musicPlaylistItems).values(rows).run();
      }
      const row = tx.update(musicPlaylists).set({ updatedAt: new Date() })
        .where(eq(musicPlaylists.id, id)).returning().get();
      return row ? withPaths(row, next) : null;
    });
  }

  /** Delete one of the user's playlists with its tracks. False when it is not theirs. */
  static delete(userId: number, id: number): boolean {
    return db.transaction(tx => {
      const removed = tx.delete(musicPlaylists)
        .where(and(eq(musicPlaylists.id, id), eq(musicPlaylists.userId, userId)))
        .returning({ id: musicPlaylists.id }).all();
      if (removed.length === 0) return false;
      tx.delete(musicPlaylistItems).where(eq(musicPlaylistItems.playlistId, id)).run();
      return true;
    });
  }

  /** Every playlist and track, of every user — for --reset-user, which removes all users. */
  static deleteAll(within?: Tx): void {
    const wipe = (tx: Tx) => {
      tx.delete(musicPlaylistItems).run();
      tx.delete(musicPlaylists).run();
    };
    if (within) wipe(within); else db.transaction(wipe);
  }
}
