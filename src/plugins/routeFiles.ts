import { Elysia, t, sse } from "elysia";
import { resolve, join, basename, dirname, extname } from "node:path";
import { readdir, stat, lstat, mkdir, rm, chmod, chown, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { authGuard } from "./authGuard";
import { config } from "../config";
import { envConfig } from "../env-config";
import { canonicalDir, canonicalTarget, isProtectedRoot } from "../lib/bind-paths";
import { resolveEntryWithin, resolveWithin } from "../lib/path-guard";
import { bins, commands } from "../lib/commands";
import { ARCHIVE_KINDS, jobs, type JobSummary } from "../lib/jobs";
import { DEFAULT_ARCHIVE_LIMITS, archiveKind } from "../lib/archives";
import { compressAsOwner, extractAsOwner } from "../lib/file-worker/as-owner";
import { parseFile } from "music-metadata";
import NodeID3 from "node-id3";
import { ART_MAX_BYTES, ART_TYPES, invalidChange, readEditableTags, removeArt, sniffArtType, writeArt, writeTagChanges } from "../lib/id3-tags";
import { classifyDenial, denialMessage, fullDiskAccessStatus, host, isPrivacyDenial, parseFlags, probes, type Operation } from "../lib/macos-privacy";
import { StreamAggregator, drainStream } from "../lib/sse";
import { abandonUpload, checkChunkQuery, receiveChunk, sweepStaleUploads } from "../lib/chunked-upload";
import type { SSEMsg } from "../lib/sse";
import { SettingsStore } from "../stores/settings-store";
import { UPLOAD_ID_RE } from "../constants/http";
import { listDir } from "../lib/list-dir";
import { planRenameBatch, renameFs, runRenameBatch } from "../lib/rename-batch";

// ─── Path security ────────────────────────────────────────────────────────────

/** Resolve a path to go into and verify it stays within config.filesRoot, through every symlink. */
function guardPath(inputPath: string): string {
  return resolveWithin(inputPath, config.filesRoot);
}

/**
 * Resolve a path acted on as an entry -- deleted, renamed, copied or moved -- and verify it
 * lies within config.filesRoot. Only its parent is canonicalised: these operate on a symlink
 * itself, and following it would make a link pointing outside the root impossible to remove.
 * Single-argument, like guardPath, so it is safe to hand to `.map`.
 */
function guardEntry(inputPath: string): string {
  return resolveEntryWithin(inputPath, config.filesRoot);
}

/**
 * Legacy `x-` media types Bun reports, mapped to their registered equivalents.
 *
 * Browsers vary in how forgiving they are: Firefox will not decode `audio/x-flac` at all,
 * so a perfectly playable file is rejected before the decoder ever sees it. The registered
 * names (audio/flac is RFC 9639) are understood everywhere.
 */
const CANONICAL_MIME: Record<string, string> = {
  "audio/x-flac": "audio/flac",
  "audio/x-wav":  "audio/wav",
  "audio/x-m4a":  "audio/mp4",
  "audio/x-aac":  "audio/aac",
};

function canonicalMime(type: string): string {
  return CANONICAL_MIME[type] ?? type;
}

/**
 * Percent-encode a string for an RFC 5987 ext-value, as used by `filename*`.
 *
 * encodeURIComponent is close but not sufficient: it leaves ' ( ) * unescaped, and none of
 * those are in RFC 5987's attr-char set. A client that validates strictly discards the
 * whole filename* and falls back to the ASCII filename, which for a name like
 * "Album (2026).flac" means losing the parenthesised part of a perfectly ordinary title.
 */
function rfc5987(value: string): string {
  return encodeURIComponent(value)
    .replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Image types embedded artwork may be served as. Anything else is not rendered as such. */
const ART_MIME = new Set([
  "image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp", "image/avif",
]);

// ─── Online metadata lookup ───────────────────────────────────────────────────

/** A track suggestion from an external catalogue. */
interface LookupCandidate {
  title:  string;
  artist: string;
  album:  string;
  genre:  string | null;
  year:   string | null;
  artworkUrl: string | null;
  source: "itunes" | "musicbrainz";
}

/** Neither service is load-bearing, so a slow one must not hold a request open. */
const LOOKUP_TIMEOUT_MS = 8_000;

interface ItunesTrack {
  trackName?:        string;
  artistName?:       string;
  collectionName?:   string;
  primaryGenreName?: string;
  releaseDate?:      string;
  artworkUrl100?:    string;
}

async function lookupItunes(q: string, limit = 5): Promise<LookupCandidate[]> {
  // No country parameter: results should follow the caller's query, not a locale this
  // server happens to be configured with.
  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=music&limit=${limit}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
    if (!res.ok) return [];
    const data = await res.json() as { results?: ItunesTrack[] };
    return (data.results ?? [])
      .filter(r => r.trackName && r.artistName)
      .map(r => ({
        title:  r.trackName!,
        artist: r.artistName!,
        album:  r.collectionName ?? r.trackName!,
        genre:  r.primaryGenreName ?? null,
        year:   r.releaseDate?.slice(0, 4) ?? null,
        // The 100px thumbnail URL yields a usable cover by substitution; iTunes serves the
        // larger size from the same path.
        artworkUrl: r.artworkUrl100?.replace("100x100bb", "600x600bb") ?? null,
        source: "itunes" as const,
      }));
  } catch {
    return [];   // offline, blocked, or timed out — the caller falls through
  }
}

interface MBRecording {
  title?: string;
  "artist-credit"?: Array<{ artist?: { name?: string } }>;
  releases?: Array<{ title?: string; date?: string }>;
}

async function lookupMusicBrainz(q: string, limit = 5): Promise<LookupCandidate[]> {
  const url = `https://musicbrainz.org/ws/2/recording/?query=${encodeURIComponent(q)}&fmt=json&limit=${limit}`;
  try {
    const res = await fetch(url, {
      // MusicBrainz requires a User-Agent identifying the application and a contact URL;
      // requests without one are rejected or throttled.
      headers: { "User-Agent": `anpan-os/${process.env.APP_VERSION ?? "dev"} ( https://github.com/deckyfx/anpan-os )` },
      signal:  AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
    if (!res.ok) return [];
    const data = await res.json() as { recordings?: MBRecording[] };
    return (data.recordings ?? [])
      .filter(r => r.title)
      .map(r => ({
        title:  r.title!,
        artist: r["artist-credit"]?.[0]?.artist?.name ?? "",
        album:  r.releases?.[0]?.title ?? r.title!,
        genre:  null,
        year:   r.releases?.[0]?.date?.slice(0, 4) ?? null,
        // Cover Art Archive would need a second round trip per candidate; left for the
        // user to supply rather than firing N more external requests per search.
        artworkUrl: null,
        source: "musicbrainz" as const,
      }));
  } catch {
    return [];
  }
}

/**
 * Why `path` must not be deleted, or null. Only exact roots are refused — the files root, a
 * system or shared root, and anything holding anpan-os's own config and database; what lies
 * below them is the user's to delete.
 */
/** Whether `dir` is `target` itself or lies somewhere beneath it. */
function isAtOrBelow(dir: string, target: string): boolean {
  // "/" holds everything; the generic prefix test would look for "//" and miss it.
  return target === "/" || dir === target || dir.startsWith(`${target}/`);
}

/**
 * Why deleting `path` must be refused, or null when it may go ahead.
 *
 * Every comparison is made on canonical paths as well as the spellings given. `rm` follows
 * symlinks in the parent components, so a guard that compares spellings alone can be walked
 * around: with RUNTIME_CONFIG_DIR=/opt/anpan symlinked to /DATA/AppData/anpan, deleting
 * /DATA/AppData/anpan matched nothing and removed the database as root. macOS does the same
 * on its own, since /var is a link into /private/var. The literal comparisons stay too, so
 * a path that cannot be canonicalised is still caught by its spelling.
 */
async function deleteRefusal(path: string): Promise<string | null> {
  const target = await canonicalTarget(path);

  const root = resolve(config.filesRoot);
  if (path === root || target === await canonicalDir(root)) {
    return "The file manager's root folder cannot be deleted";
  }
  if (await isProtectedRoot(path)) return `${path} is a system or shared folder and cannot be deleted`;

  const configDir = resolve(envConfig.RUNTIME_CONFIG_DIR);
  if (isAtOrBelow(configDir, path) || isAtOrBelow(await canonicalDir(configDir), target)) {
    return `${path} holds anpan-os's own configuration and database`;
  }
  return null;
}

/**
 * The Files bookmarks as stored; a malformed value reads as none. A read that fails throws:
 * the list is saved whole, so answering "none" would let the next save erase it.
 */
async function storedBookmarks(): Promise<{ name: string; path: string }[]> {
  const raw = await SettingsStore.get("files_bookmarks");
  try {
    const parsed: unknown = JSON.parse(raw ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is { name: string; path: string } =>
        typeof item?.name === "string" && typeof item?.path === "string",
    );
  } catch {
    return [];
  }
}

async function saveBookmarks(bookmarks: { name: string; path: string }[]) {
  await SettingsStore.set("files_bookmarks", JSON.stringify(bookmarks));
  return { bookmarks };
}

const bookmarkBody = t.Object({ name: t.String({ minLength: 1 }), path: t.String({ minLength: 1 }) });
/** For a rename: any stored path, an empty one included, so that such a row can be mended. */
const storedBookmarkBody = t.Object({ name: t.String({ minLength: 1 }), path: t.String() });

/** The Files settings saves, one after another. */
let configSaves: Promise<unknown> = Promise.resolve();

function inConfigTurn<T>(job: () => Promise<T>): Promise<T> {
  const result = configSaves.then(job, job);
  configSaves = result;
  return result;
}

function forbidden()   { return Response.json({ error: "Access denied" },     { status: 403 }); }
function notFound()    { return Response.json({ error: "Not found" },          { status: 404 }); }
function tooLarge()    { return Response.json({ error: "File too large" },     { status: 413 }); }
function serverError() { return Response.json({ error: "Internal server error" }, { status: 500 }); }

/**
 * The 403 for a path macOS's privacy protection refused, or null when `err` is anything
 * else. Without it the user saw "Not found" or "Internal server error" for a folder that
 * is right there and listable over SSH; the message names the cause and the fix.
 */
/**
 * The nearest folder or file that exists on the way to `path`, `path` itself if it does. A refused
 * creation fails before its target exists, and the lock or protection that refused it is on the
 * folder it was made in.
 */
async function existingAncestor(path: string): Promise<string | null> {
  const root = resolve(config.filesRoot);
  for (let p = path; ; p = dirname(p)) {
    // Never above the Files root: a root that is not there yet (a creation under it is let
    // through) would otherwise have the folder above it inspected and named to the caller.
    if (!(root === "/" || p === root || p.startsWith(`${root}/`))) return null;
    if (await lstat(p).then(() => true, () => false)) return p;
    if (dirname(p) === p) return null;
  }
}

async function privacyBlocked(err: unknown, path: string, op: Operation): Promise<Response | null> {
  if (!isPrivacyDenial(err)) return null;
  // Asked at the time, what can be known of why: the same error comes from a locked or
  // system-protected item, which no grant opens, so the message says what the evidence supports.
  // A write is judged by what exists: the file being changed, or, for one being made, its folder.
  // Nothing inside the Files root to look at: then nothing is looked at, and the answer is the
  // general one.
  const inspected = op === "write" ? await existingAncestor(path) : path;
  const [grant, flags] = await Promise.all([fullDiskAccessStatus(), inspected ? probes.flags(inspected) : ""]);
  const cause = classifyDenial(path, parseFlags(flags), grant, op);
  return Response.json({ error: denialMessage(path, cause, process.execPath, host.launchKind, inspected ?? path) }, { status: 403 });
}

/** Longest single-line tag value accepted; far past any real title or name. */
const TAG_TEXT_MAX = 1024;
/** Longest comment or lyrics accepted. */
const TAG_LONG_TEXT_MAX = 64 * 1024;

/**
 * The guarded path of an existing MP3 for the tag routes, or the response refusing it.
 *
 * MP3 only: ID3 is MP3's tagging format, and node-id3 would prepend a tag to anything else.
 * The name is checked, and so is the file it leads to: a link called x.mp3 that points at a
 * text file is not an MP3, and the tag writers follow links.
 */
async function mp3Target(path: string): Promise<string | Response> {
  let resolved: string;
  try { resolved = guardPath(path); } catch { return forbidden(); }
  if (extname(resolved).toLowerCase() !== ".mp3") {
    return Response.json({ error: "Only MP3 files can be tagged" }, { status: 422 });
  }
  if (!(await stat(resolved).catch(() => null))?.isFile()) return notFound();
  const real = await realpath(resolved).catch(() => null);
  if (real === null) return notFound();
  if (extname(real).toLowerCase() !== ".mp3") {
    return Response.json({ error: "Only MP3 files can be tagged" }, { status: 422 });
  }
  return resolved;
}

/**
 * 202 with the archive job `start` starts, or 409 with the compress or extract already running.
 *
 * One at a time, server-wide. Each job's admission checks (a tar read into memory up to a
 * share of RAM, the free space, files.extract_max_gb) look at the machine as it is, not at
 * what other jobs are about to take, so two at once could each pass and together run out
 * of memory or disk. Checked and started without an await between, as the backup routes
 * do, so two requests cannot both find nothing running. File jobs hold no stack, so the job
 * manager itself never refuses one.
 */
function startArchiveJob(
  set: { status?: number | string },
  start: () => ReturnType<typeof jobs.start>,
): { job: JobSummary } | { error: string; job: JobSummary } {
  const running = jobs.list().find(j => j.status === "running" && ARCHIVE_KINDS.has(j.kind));
  if (running) { set.status = 409; return { error: "Another compress or extract is running", job: running }; }
  const started = start();
  if (!started.ok) { set.status = 409; return { error: `"${started.busyWith.title}" is still running`, job: started.busyWith }; }
  set.status = 202;
  return { job: started.job };
}

// ─── Upload temp files ────────────────────────────────────────────────────────

/**
 * A name that is one plain path segment: not empty, no separator, not "." or "..".
 *
 * Shared by every upload route so they cannot drift apart. The abandon route once checked
 * only the separator, so "." and ".." passed it while the chunk route refused them.
 */
function isPlainFileName(name: string): boolean {
  return name !== "" && name === basename(name) && name !== "." && name !== "..";
}

// ─── Binary detection ─────────────────────────────────────────────────────────

/**
 * Peek the first 8 KB and decide whether the content is binary.
 * Rules (same heuristic used by git and GNU file):
 *   1. Any null byte  → binary
 *   2. >30 % non-printable bytes (outside tab/LF/CR/space-~) → binary
 */
function isBinaryContent(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0) return true;
  }
  if (bytes.length === 0) return false;
  let nonText = 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if ((b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) || b > 0x7e) nonText++;
  }
  return nonText / bytes.length > 0.30;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Why `destination` cannot take a copy or a move, or null when it can: it must be a folder
 * that exists now. cp, mv and rsync given a path that is not a folder take it as the new name
 * of the source instead (replacing a file there), so a stale choice, or a folder replaced by a
 * file since, would rename or overwrite rather than put the source inside it. Followed
 * through links, as the guard has already resolved them within the root.
 */
async function destinationProblem(destination: string): Promise<string | null> {
  const st = await stat(destination).catch(() => null);
  if (!st) return `The destination folder no longer exists: ${destination}`;
  if (!st.isDirectory()) return `The destination is not a folder: ${destination}`;
  return null;
}

// ─── Plugin ───────────────────────────────────────────────────────────────────


export function filesPlugin(jwtSecret: string) {
  return new Elysia({ prefix: "/api/files" })
    .use(authGuard(jwtSecret))

    // GET /api/files/list?path=
    .get("/list", async ({ query }) => {
      let resolved: string;
      try { resolved = guardPath(query.path); } catch { return forbidden(); }
      try {
        return await listDir(resolved);
      } catch (err) {
        return (await privacyBlocked(err, resolved, "read")) ?? notFound();
      }
    }, { query: t.Object({ path: t.String() }) })

    // GET /api/files/read?path=
    // Returns { content, binary } — client uses `binary` to decide UI,
    // no extension whitelist needed.
    .get("/read", async ({ query }) => {
      let resolved: string;
      try { resolved = guardPath(query.path); } catch { return forbidden(); }
      try {
        const file = Bun.file(resolved);
        if (!(await file.exists())) return notFound();

        // Peek first 8 KB to detect binary without reading the whole file
        const peekSize = Math.min(file.size, 8192);
        const peek = new Uint8Array(await file.slice(0, peekSize).arrayBuffer());
        if (isBinaryContent(peek)) return { content: "", binary: true };

        // Text file — enforce a 2 MB read limit
        if (file.size > 2_097_152) return tooLarge();
        return { content: await file.text(), binary: false };
      } catch (err) {
        return (await privacyBlocked(err, resolved, "read")) ?? serverError();
      }
    }, { query: t.Object({ path: t.String() }) })

    // PUT /api/files/write
    .put("/write", async ({ body }) => {
      let resolved: string;
      try { resolved = guardPath(body.path); } catch { return forbidden(); }
      try {
        await Bun.write(resolved, body.content);
        return { ok: true };
      } catch (err) {
        return (await privacyBlocked(err, resolved, "write")) ?? serverError();
      }
    }, { body: t.Object({ path: t.String(), content: t.String() }) })

    // POST /api/files/mkdir
    //
    // Makes the folder and any missing parents, and succeeds when it is already there. With
    // `exclusive`, it makes this one folder only, in a parent that exists, and refuses one
    // already there (409): for "Wrap in new folder…", where a folder of that name made
    // meanwhile must not be taken over and filled with the entries being wrapped.
    .post("/mkdir", async ({ body }) => {
      let resolved: string;
      try { resolved = guardPath(body.path); } catch { return forbidden(); }
      try {
        await mkdir(resolved, { recursive: body.exclusive !== true });
        return { ok: true };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (body.exclusive && code === "EEXIST") return Response.json({ error: `"${basename(resolved)}" already exists` }, { status: 409 });
        if (body.exclusive && code === "ENOENT") return Response.json({ error: "The folder to make it in no longer exists" }, { status: 404 });
        return (await privacyBlocked(err, resolved, "write")) ?? serverError();
      }
    }, { body: t.Object({ path: t.String(), exclusive: t.Optional(t.Boolean()) }) })

    // DELETE /api/files/delete
    //
    // Folders are removed with their contents. This was `recursive: false`, which fails on
    // every directory, empty or not, and the client ignored the error — so deleting a folder
    // had never worked. Recursion makes the refusals below matter: the server runs as root
    // and the files root defaults to "/".
    .delete("/delete", async ({ body }) => {
      let resolved: string;
      try { resolved = guardEntry(body.path); } catch { return forbidden(); }

      const refusal = await deleteRefusal(resolved);
      if (refusal) return Response.json({ error: refusal }, { status: 403 });

      try {
        await rm(resolved, { recursive: true });
        return { ok: true };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return notFound();
        return serverError();
      }
    }, { body: t.Object({ path: t.String() }) })

    // POST /api/files/rename
    //
    // Never replaces what is at `to` (409 instead): plain rename() would overwrite a file
    // there, or an empty folder, and the Files dialog checks the name against a listing
    // that may be out of date.
    .post("/rename", async ({ body }) => {
      // A NUL ends the path where the kernel reads it (renameat2 takes C strings), so
      // "/data/a.txt\0x" would rename /data/a.txt: refused, as fs.rename refused it.
      if (body.from.includes("\0") || body.to.includes("\0")) {
        return Response.json({ error: "A path cannot contain a NUL character" }, { status: 400 });
      }
      let from: string, to: string;
      try {
        from = guardEntry(body.from);
        to   = guardEntry(body.to);
      } catch { return forbidden(); }
      try {
        if (await renameFs.renameNoReplace(from, to) === "exists") {
          return Response.json({ error: `"${basename(to)}" already exists` }, { status: 409 });
        }
        return { ok: true };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return notFound();
        return serverError();
      }
    }, { body: t.Object({ from: t.String(), to: t.String() }) })

    /**
     * POST /api/files/rename-batch — rename several entries of one folder at once.
     *
     * Checked in full before any rename (see planRenameBatch): every path guarded as an
     * entry, valid new names, one folder, no name twice, no swap (a→b with b→a: refused, not
     * run through temporary names), no new name already taken unless its owner is renamed
     * away too. Then one rename at a time, none replacing anything. If one fails while they
     * run, those done are renamed back where possible, and the answer reports what became of
     * each, in the order given. A service stopped part-way is not resumed: the report is
     * held in memory only.
     */
    .post("/rename-batch", async ({ body }) => {
      const plan = await planRenameBatch(body.renames, guardEntry);
      if ("status" in plan) return Response.json({ error: plan.error }, { status: plan.status });
      const outcome = await runRenameBatch(plan);
      if (outcome.ok) return { ok: true, results: outcome.results };
      return Response.json(
        { error: outcome.error, results: outcome.results, rolledBack: outcome.rolledBack },
        { status: outcome.rolledBack ? 409 : 500 },
      );
    }, {
      body: t.Object({ renames: t.Array(t.Object({ from: t.String(), to: t.String() })) }),
      detail: { summary: "Rename several entries of one folder at once: checked in full first; on a failure, those done are renamed back where possible and each is reported" },
    })

    // GET /api/files/download?path=
    // Range is served explicitly rather than left to Bun's implicit handling of
    // file-backed responses. That implicit path works for a route defined in isolation,
    // but not once the route is inside this plugin: the response arrives without
    // Content-Length or Accept-Ranges, and a Range request is answered 200 with the whole
    // body. A media element treats such a resource as non-seekable, so audio and video
    // previews would play but refuse to scrub.
    .get("/download", async ({ query, request, set }) => {
      let resolved: string;
      try { resolved = guardPath(query.path); } catch { return forbidden(); }
      const file = Bun.file(resolved);
      if (!(await file.exists())) return notFound();

      const size = file.size;
      const type = canonicalMime(file.type || "application/octet-stream");
      // The preview asks for inline; "attachment" tells the browser to save rather than
      // render, which is right for the Download action and wrong for a <video> or <audio>.
      // RFC 6266 filename* carries the UTF-8 name, since filename="" is ASCII-only and
      // these are frequently not ASCII at all.
      const name = basename(resolved);
      // filename="" is a header value, so it must stay printable ASCII — a raw name like
      // "01 ベリーグッド.flac" makes the whole response throw, which surfaced as a 500 on
      // both preview and download for every non-ASCII filename. The readable name travels
      // in filename* instead, which is defined as UTF-8 and which every current browser
      // prefers when both are present.
      const asciiName = name.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
      const disposition =
        `${query.inline === "1" ? "inline" : "attachment"}; `
        + `filename="${asciiName}"; `
        + `filename*=UTF-8''${rfc5987(name)}`;
      const range = request.headers.get("range");

      // Only "bytes=start-end" is honoured; multi-range requests are rare and no browser
      // needs them for media playback, so anything else falls through to the full body.
      const match = range?.match(/^bytes=(\d*)-(\d*)$/);
      if (match) {
        const [, rawStart, rawEnd] = match;
        // "bytes=-500" means the final 500 bytes, not a range starting at zero.
        const suffix = rawStart === "";
        const start  = suffix ? Math.max(0, size - Number(rawEnd)) : Number(rawStart);
        const end    = suffix || rawEnd === "" ? size - 1 : Math.min(Number(rawEnd), size - 1);

        if (!Number.isFinite(start) || start >= size || start > end) {
          set.status = 416;
          set.headers["content-range"] = `bytes */${size}`;
          return "Range Not Satisfiable";
        }

        // A client may ask for the whole remainder ("bytes=0-"). Serving fewer bytes than
        // requested is allowed as long as Content-Range describes what was actually sent,
        // so the chunk is capped to keep an open-ended range off the heap.
        const MAX_CHUNK = 8 * 1024 * 1024;
        const cappedEnd = Math.min(end, start + MAX_CHUNK - 1);

        // Read the slice into memory rather than handing back a lazy file slice: passing a
        // sliced BunFile through this plugin yields a body that honours the start offset
        // but streams to EOF, so the response would contradict its own Content-Range.
        const chunk = await file.slice(start, cappedEnd + 1).arrayBuffer();

        return new Response(chunk, {
          status: 206,
          headers: {
            "Content-Range":       `bytes ${start}-${cappedEnd}/${size}`,
            "Content-Length":      String(chunk.byteLength),
            "Accept-Ranges":       "bytes",
            "Content-Disposition": disposition,
            "Content-Type":        type,
          },
        });
      }

      return new Response(file, {
        headers: {
          // Advertise range support, or the browser will not offer a seek bar at all.
          "Accept-Ranges":       "bytes",
          "Content-Length":      String(size),
          "Content-Disposition": disposition,
          "Content-Type":        type,
        },
      });
    }, { query: t.Object({ path: t.String(), inline: t.Optional(t.String()) }) })

    // PUT /api/files/upload?path=<dir>&name=<file>&id=<uuid>&offset=<n>&total=<n>
    //
    // One chunk of a file, as the raw body (see UPLOAD_CHUNK_SIZE for why chunks). The
    // multipart POST this replaces was cut off by Bun's 128 MB body limit, so a 4 GB ISO
    // never arrived and the dialog waited forever. A new method rather than a changed POST,
    // so a tab still running the old SPA gets a 404 instead of a corrupted file.
    //
    // Chunks accumulate in a hidden temp file named by the upload id, beside the destination,
    // which is renamed into place only when the last byte has arrived — an interrupted upload
    // never leaves a truncated file under the real name, or replaces a good one with it.
    //
    // Chunks must arrive in order. One at an offset the temp file already covers is a retry
    // and overwrites from there; one past its end would leave a gap, and is refused with 409
    // and the size actually held, so the client resumes from what the server has.
    .put("/upload", async ({ query, request }) => {
      const { name } = query;
      if (!isPlainFileName(name)) return Response.json({ error: "Invalid file name" }, { status: 400 });
      const refused = checkChunkQuery(query);
      if (refused) return refused;
      let dest: string;
      try { dest = guardPath(join(guardPath(query.path), name)); } catch { return forbidden(); }
      return receiveChunk(dest, query, request, () => sweepStaleUploads(dirname(dest), name));
    }, {
      // Read the body ourselves, after the auth guard.
      parse: "none",
      query: t.Object({
        path:   t.String(),
        name:   t.String(),
        id:     t.String(),
        offset: t.Numeric({ minimum: 0 }),
        total:  t.Numeric({ minimum: 0 }),
      }),
    })

    // DELETE /api/files/upload?path=<dir>&name=<file>&id=<uuid> — abandon an upload
    .delete("/upload", async ({ query }) => {
      if (!UPLOAD_ID_RE.test(query.id)) return Response.json({ error: "Invalid upload id" }, { status: 400 });
      const name = query.name;
      if (!isPlainFileName(name)) return Response.json({ error: "Invalid file name" }, { status: 400 });
      let dest: string;
      try { dest = guardPath(join(guardPath(query.path), name)); } catch { return forbidden(); }
      // Under the same lock as the chunks: removing the file under an in-flight write leaves
      // that request writing to an unlinked inode and failing its rename.
      await abandonUpload(dest, query.id);
      return { ok: true };
    }, {
      query: t.Object({ path: t.String(), name: t.String(), id: t.String() }),
    })

    // POST /api/files/chmod
    .post("/chmod", async ({ body, set }) => {
      let resolved: string;
      try { resolved = guardPath(body.path); } catch { return forbidden(); }
      const mode = parseInt(body.mode, 8);
      if (isNaN(mode) || mode < 0 || mode > 0o777) {
        set.status = 400;
        return { error: "Invalid mode" };
      }
      try {
        if (body.recursive) {
          const proc = Bun.spawn(["chmod", "-R", body.mode, resolved], { stderr: "pipe" });
          const exitCode = await proc.exited;
          if (exitCode !== 0) {
            const errText = await new Response(proc.stderr).text();
            set.status = 500;
            return { error: errText.trim() || "chmod -R failed" };
          }
        } else {
          await chmod(resolved, mode);
        }
        return { ok: true };
      } catch (e) {
        set.status = 500;
        return { error: e instanceof Error ? e.message : "chmod failed" };
      }
    }, { body: t.Object({ path: t.String(), mode: t.String(), recursive: t.Optional(t.Boolean()) }) })

    // POST /api/files/chown
    .post("/chown", async ({ body, set }) => {
      let resolved: string;
      try { resolved = guardPath(body.path); } catch { return forbidden(); }

      const resolveId = (value: string, kind: "user" | "group"): number | null => {
        const n = parseInt(value, 10);
        if (!isNaN(n) && String(n) === value.trim()) return n;
        const flag = kind === "user" ? "-u" : "-g";
        const proc = Bun.spawnSync(["id", flag, value.trim()]);
        if (proc.exitCode !== 0) return null;
        const parsed = parseInt(proc.stdout.toString().trim(), 10);
        return isNaN(parsed) ? null : parsed;
      };

      const uid = resolveId(body.owner, "user");
      const gid = resolveId(body.group, "group");

      if (uid === null) { set.status = 400; return { error: `Unknown user: ${body.owner}` }; }
      if (gid === null) { set.status = 400; return { error: `Unknown group: ${body.group}` }; }

      try {
        if (body.recursive) {
          const proc = Bun.spawn(["chown", "-R", `${uid}:${gid}`, resolved], { stderr: "pipe" });
          const exitCode = await proc.exited;
          if (exitCode !== 0) {
            const errText = await new Response(proc.stderr).text();
            set.status = 500;
            return { error: errText.trim() || "chown -R failed" };
          }
        } else {
          await chown(resolved, uid, gid);
        }
        return { ok: true };
      } catch (e) {
        set.status = 500;
        return { error: e instanceof Error ? e.message : "chown failed" };
      }
    }, { body: t.Object({ path: t.String(), owner: t.String(), group: t.String(), recursive: t.Optional(t.Boolean()) }) })

    /**
     * POST /api/files/compress — zip `paths` into a new zip in `dest`, as a job (202).
     *
     * A job rather than a request: a large folder takes longer to compress than a reverse
     * proxy keeps a request open. The zip is named after the item (`Archive.zip` for several)
     * and never replaces a file; see compressToZip. Done as the destination folder's owner;
     * see compressAsOwner. Paths are guarded as entries, like copy:
     * the walk does not follow symlinks, so a link is skipped rather than archived. 409 with
     * the running job while another compress or extract runs; see startArchiveJob.
     */
    .post("/compress", async ({ body, set }) => {
      let sources: string[], dest: string;
      try {
        sources = body.paths.map(guardEntry);
        dest    = guardPath(body.dest);
      } catch { return forbidden(); }
      if (!(await stat(dest).catch(() => null))?.isDirectory()) {
        set.status = 404; return { error: "The destination folder does not exist" };
      }
      for (const src of sources) {
        if (!(await lstat(src).catch(() => null))) { set.status = 404; return { error: `${basename(src)} no longer exists` }; }
      }
      const names = sources.map(s => basename(s));
      if (new Set(names).size !== names.length) {
        set.status = 422; return { error: "Two of the items have the same name" };
      }
      return startArchiveJob(set, () => jobs.start(
        { kind: "compress", title: names.length === 1 ? `Compress ${names[0]}` : `Compress ${names.length} items` },
        async ctx => { await compressAsOwner(ctx, sources, dest, DEFAULT_ARCHIVE_LIMITS, config.filesRoot); },
      ));
    }, {
      body: t.Object({ paths: t.Array(t.String(), { minItems: 1, maxItems: 10_000 }), dest: t.String() }),
      detail: { summary: "Compress files and folders to a zip (starts a job)" },
    })

    /**
     * POST /api/files/extract — extract a zip, tar or tar.gz into a new folder in `dest`, as a
     * job (202). The archive's index is checked before anything is written (names leading out
     * of the folder, entry count, size, free space); see extractArchive. Done as the
     * destination folder's owner; see extractAsOwner. 409 with the running
     * job while another compress or extract runs; see startArchiveJob.
     */
    .post("/extract", async ({ body, set }) => {
      let archive: string, dest: string;
      try {
        archive = guardPath(body.path);
        dest    = guardPath(body.dest);
      } catch { return forbidden(); }
      if (!(await stat(archive).catch(() => null))?.isFile()) return notFound();
      if (!archiveKind(basename(archive))) {
        set.status = 422; return { error: "Only zip, tar, tar.gz and tgz archives can be extracted" };
      }
      if (!(await stat(dest).catch(() => null))?.isDirectory()) {
        set.status = 404; return { error: "The destination folder does not exist" };
      }
      const limits = { ...DEFAULT_ARCHIVE_LIMITS, maxBytes: config.extractMaxBytes };
      return startArchiveJob(set, () => jobs.start(
        { kind: "extract", title: `Extract ${basename(archive)}` },
        async ctx => { await extractAsOwner(ctx, archive, dest, limits, config.filesRoot); },
      ));
    }, {
      body: t.Object({ path: t.String(), dest: t.String() }),
      detail: { summary: "Extract a zip, tar or tar.gz archive (starts a job)" },
    })

    // GET /api/files/home — return homedir if within filesRoot, else filesRoot. The root
    // comes along so the address bar can tell which of its folders the user may open.
    .get("/home", () => {
      const root = resolve(config.filesRoot);
      try {
        const guarded = guardPath(homedir());
        return { path: guarded, root };
      } catch {
        // The resolved root, as `root` says it, not the configured spelling (it may be relative).
        return { path: root, root };
      }
    })

    /**
     * GET /api/files/audio-meta?path= — tags and technical detail for one audio file.
     *
     * Cover art is deliberately excluded and served by /audio-art instead: embedded art
     * routinely runs to hundreds of kilobytes, and base64 in JSON would inflate it by a
     * third and make it uncacheable.
     */
    .get("/audio-meta", async ({ query }) => {
      let resolved: string;
      try { resolved = guardPath(query.path); } catch { return forbidden(); }
      if (!(await Bun.file(resolved).exists())) return notFound();

      let parsed: Awaited<ReturnType<typeof parseFile>>;
      try {
        parsed = await parseFile(resolved);
      } catch {
        // An unreadable or non-audio file is an expected outcome here, not a fault.
        return Response.json({ error: "Could not read audio metadata" }, { status: 422 });
      }

      const { common, format } = parsed;
      return {
        title:    common.title  ?? null,
        artist:   common.artist ?? null,
        album:    common.album  ?? null,
        albumArtist: common.albumArtist ?? null,
        genre:    common.genres?.[0] ?? null,
        year:     common.year   ?? null,
        track:    common.trackNumber ?? null,
        trackOf:  common.trackTotal ?? null,
        container:  format.container  ?? null,
        codec:      format.codec      ?? null,
        bitrate:    format.bitrate    ? Math.round(format.bitrate) : null,
        sampleRate: format.sampleRate ?? null,
        bitsPerSample: format.bitsPerSample ?? null,
        channels:   format.numberOfChannels ?? null,
        duration:   format.duration   ?? null,
        lossless:   format.lossless   ?? null,
        hasArt:     (parsed.common.picture?.length ?? 0) > 0,
      };
    }, { query: t.Object({ path: t.String() }) })

    /** GET /api/files/audio-art?path= — the first embedded cover image, as raw bytes. */
    .get("/audio-art", async ({ query }) => {
      let resolved: string;
      try { resolved = guardPath(query.path); } catch { return forbidden(); }
      if (!(await Bun.file(resolved).exists())) return notFound();

      let pic: { format: string; data: Uint8Array } | undefined;
      try {
        pic = (await parseFile(resolved)).common.picture?.[0];
      } catch {
        return notFound();
      }
      if (!pic) return notFound();

      return new Response(new Uint8Array(pic.data), {
        headers: {
          // pic.format is data from inside the file, so a crafted track could declare
          // text/html and — on a same-origin, cookie-authenticated route — have it
          // rendered as markup in the app's own origin. Anything unrecognised is served
          // as a generic binary, and nosniff stops the browser second-guessing that.
          "Content-Type":  ART_MIME.has(pic.format) ? pic.format : "application/octet-stream",
          "X-Content-Type-Options": "nosniff",
          "Content-Length": String(pic.data.length),
          // Private: this is the user's own library, not something a shared proxy may hold.
          // Not cached without asking: a cover replaced from the Files menu would otherwise stay
          // the old one in a reopened preview, which has no way to know. A cover is small.
          "Cache-Control": "private, no-cache",
        },
      });
    }, { query: t.Object({ path: t.String() }) })

    /**
     * POST /api/files/audio-tags-copy — copy tags from one audio file onto an MP3.
     *
     * Artwork is included, unlike the online lookup: both paths are local and already
     * constrained by guardPath, so there is no request to a caller-supplied address here.
     */
    .post("/audio-tags-copy", async ({ body }) => {
      let from: string, to: string;
      try {
        from = guardPath(body.from);
        to   = guardPath(body.to);
      } catch { return forbidden(); }

      if (extname(to).toLowerCase() !== ".mp3") {
        return Response.json({ error: "Tags can only be written to MP3 files" }, { status: 422 });
      }
      if (from === to) {
        return Response.json({ error: "Source and destination are the same file" }, { status: 422 });
      }
      if (!(await Bun.file(from).exists()) || !(await Bun.file(to).exists())) return notFound();

      let parsed: Awaited<ReturnType<typeof parseFile>>;
      try {
        parsed = await parseFile(from);
      } catch {
        return Response.json({ error: "Could not read tags from the source file" }, { status: 422 });
      }

      const { common } = parsed;
      const tags: Record<string, unknown> = {};
      if (common.title)  tags.title  = common.title;
      if (common.artist) tags.artist = common.artist;
      if (common.album)  tags.album  = common.album;
      if (common.genres?.[0]) tags.genre = common.genres[0];
      if (common.year)   tags.year   = String(common.year);

      const pic = common.picture?.[0];
      if (pic) {
        tags.image = {
          mime: pic.format,
          type: { id: 3, name: "front cover" },
          description: pic.description ?? "",
          imageBuffer: Buffer.from(pic.data),
        };
      }

      // Track number is deliberately excluded: it identifies a position within an album,
      // so copying it from another track is nearly always wrong.
      if (Object.keys(tags).length === 0) {
        return Response.json({ error: "The source file has no tags to copy" }, { status: 422 });
      }

      try {
        const result = NodeID3.update(tags, to);
        if (result !== true) {
          return Response.json(
            { error: result instanceof Error ? result.message : "Failed to write tags" },
            { status: 500 },
          );
        }
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : "Failed to write tags" },
          { status: 500 },
        );
      }

      return { ok: true, copied: Object.keys(tags) };
    }, { body: t.Object({ from: t.String(), to: t.String() }) })

    /**
     * GET /api/files/audio-lookup?q= — candidate track metadata from iTunes, then
     * MusicBrainz if iTunes returns nothing.
     *
     * Gated on files.metadata_lookup. This is the only route in anpan-os that sends user
     * data to a third party — the query describes what is in someone's library — so it
     * stays off until explicitly enabled rather than degrading quietly.
     */
    .get("/audio-lookup", async ({ query }) => {
      if (!config.metadataLookupEnabled) {
        return Response.json(
          { error: "Online metadata lookup is disabled. Set files.metadata_lookup = true in config.toml." },
          { status: 403 },
        );
      }

      const q = query.q.trim();
      if (!q) return Response.json({ error: "Empty query" }, { status: 422 });

      const candidates = await lookupItunes(q);
      if (candidates.length > 0) return { candidates, source: "itunes" };

      const fallback = await lookupMusicBrainz(q);
      return { candidates: fallback, source: "musicbrainz" };
    }, { query: t.Object({ q: t.String() }) })

    /**
     * GET /api/files/audio-tags?path= — the ID3 frames the tag editor shows, as written.
     *
     * Unlike /audio-meta, which describes any audio file through music-metadata, this reads the
     * MP3's own frames: the editor saves back what it loads, so it must load what is there.
     */
    .get("/audio-tags", async ({ query }) => {
      const target = await mp3Target(query.path);
      if (target instanceof Response) return target;
      try {
        return await readEditableTags(target);
      } catch {
        return Response.json({ error: "Could not read the tags of this file" }, { status: 422 });
      }
    }, {
      query: t.Object({ path: t.String() }),
      detail: { summary: "Read the editable ID3 tags of an MP3" },
    })

    /**
     * POST /api/files/audio-tags — write ID3 tags to an MP3.
     *
     * MP3 only: node-id3 writes ID3 frames, which is not the tagging format FLAC or MP4
     * use. Editing those would mean remuxing through ffmpeg — a whole-file rewrite to
     * change one string — so they are refused here rather than silently mishandled.
     *
     * Merges into the existing tag rather than replacing it, so frames this request does not
     * name — embedded art above all — survive an edit instead of being dropped on the first
     * save. A field left out is left alone; an empty one is removed.
     */
    .post("/audio-tags", async ({ body }) => {
      const { path, ...changes } = body;
      const target = await mp3Target(path);
      if (target instanceof Response) return target;

      if (Object.values(changes).every(v => v === undefined)) {
        return Response.json({ error: "No tags supplied" }, { status: 422 });
      }
      const invalid = invalidChange(changes);
      if (invalid) return Response.json({ error: invalid }, { status: 422 });

      try {
        return { ok: true, written: writeTagChanges(target, changes) };
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : "Failed to write tags" },
          { status: 500 },
        );
      }
    }, {
      body: t.Object({
        path:        t.String(),
        title:       t.Optional(t.String({ maxLength: TAG_TEXT_MAX })),
        artist:      t.Optional(t.String({ maxLength: TAG_TEXT_MAX })),
        album:       t.Optional(t.String({ maxLength: TAG_TEXT_MAX })),
        albumArtist: t.Optional(t.String({ maxLength: TAG_TEXT_MAX, description: "TPE2" })),
        year:        t.Optional(t.String({ pattern: "^(\\d{4})?$", description: "Four digits, or empty to remove" })),
        trackNumber: t.Optional(t.String({ pattern: "^([1-9]\\d{0,3}(/[1-9]\\d{0,3})?)?$", description: "\"3\" or \"3/12\"" })),
        discNumber:  t.Optional(t.String({ pattern: "^([1-9]\\d{0,3}(/[1-9]\\d{0,3})?)?$", description: "TPOS: \"1\" or \"1/2\"" })),
        genre:       t.Optional(t.String({ maxLength: TAG_TEXT_MAX })),
        composer:    t.Optional(t.String({ maxLength: TAG_TEXT_MAX })),
        lyricist:    t.Optional(t.String({ maxLength: TAG_TEXT_MAX, description: "TEXT" })),
        conductor:   t.Optional(t.String({ maxLength: TAG_TEXT_MAX })),
        publisher:   t.Optional(t.String({ maxLength: TAG_TEXT_MAX })),
        copyright:   t.Optional(t.String({ maxLength: TAG_TEXT_MAX })),
        bpm:         t.Optional(t.String({ pattern: "^([1-9]\\d{0,2})?$" })),
        comment:     t.Optional(t.String({ maxLength: TAG_LONG_TEXT_MAX })),
        lyrics:      t.Optional(t.String({ maxLength: TAG_LONG_TEXT_MAX, description: "Unsynchronised lyrics (USLT)" })),
      }),
      detail: { summary: "Write ID3 tags to an MP3; an empty value removes a tag" },
    })

    /**
     * PUT /api/files/audio-art — make an uploaded JPEG or PNG an MP3's front cover.
     *
     * The upload's declared type is the client's say-so; the bytes are sniffed, as for an
     * avatar, so the picture frame never claims a type its contents are not.
     */
    .put("/audio-art", async ({ body }) => {
      const target = await mp3Target(body.path);
      if (target instanceof Response) return target;

      const bytes = new Uint8Array(await body.file.arrayBuffer());
      const mime = sniffArtType(bytes);
      if (!mime) return Response.json({ error: "Artwork must be a JPEG or PNG image" }, { status: 422 });

      try {
        writeArt(target, bytes, mime);
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : "Failed to write artwork" },
          { status: 500 },
        );
      }
      return { ok: true, art: { mime, size: bytes.length } };
    }, {
      body: t.Object({
        path: t.String(),
        file: t.File({ type: [...ART_TYPES], maxSize: ART_MAX_BYTES }),
      }),
      detail: { summary: "Replace an MP3's embedded artwork (multipart: path, file)" },
    })

    /** DELETE /api/files/audio-art?path= — remove an MP3's embedded artwork. */
    .delete("/audio-art", async ({ query }) => {
      const target = await mp3Target(query.path);
      if (target instanceof Response) return target;
      try {
        return { ok: true, removed: removeArt(target) };
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : "Failed to remove artwork" },
          { status: 500 },
        );
      }
    }, {
      query: t.Object({ path: t.String() }),
      detail: { summary: "Remove an MP3's embedded artwork" },
    })

    /**
     * POST /api/files/convert-folder — SSE streaming conversion of every FLAC in a folder.
     *
     * Non-recursive: an album is one directory, and walking deeper would quietly turn
     * "convert this album" into "convert this entire library".
     *
     * Files whose .mp3 already exists are skipped rather than treated as failures, so
     * re-running after an interruption resumes instead of redoing the work.
     */
    .post(
      "/convert-folder",
      async function*({ body, request }) {
        let dir: string;
        try { dir = guardPath(body.path); } catch {
          yield sse({ data: { error: "Access denied" } satisfies SSEMsg });
          return;
        }

        const ffmpeg = bins.ffmpeg;
        if (!ffmpeg) {
          yield sse({ data: { error: "ffmpeg is not installed — see System Doctor" } satisfies SSEMsg });
          return;
        }

        let names: string[];
        try {
          names = await readdir(dir);
        } catch {
          yield sse({ data: { error: "Could not read folder" } satisfies SSEMsg });
          return;
        }

        const flacs = names.filter(n => extname(n).toLowerCase() === ".flac").sort();
        if (flacs.length === 0) {
          yield sse({ data: { error: "No FLAC files in this folder" } satisfies SSEMsg });
          return;
        }

        const agg = new StreamAggregator();
        let current: Bun.Subprocess | null = null;
        let aborted = false;

        request.signal.addEventListener("abort", () => {
          aborted = true;
          current?.kill();
          agg.end();
        }, { once: true });

        void (async () => {
          let converted = 0, skipped = 0;
          try {
            for (const [i, name] of flacs.entries()) {
              if (aborted) return;

              const source = join(dir, name);
              const target = source.slice(0, -extname(source).length) + ".mp3";

              if (await Bun.file(target).exists()) {
                skipped++;
                await agg.push({ log: `Skipped ${name} — .mp3 already exists` });
                // Progress tracks files handled, not audio decoded: per-file percentages
                // would keep resetting and tell the user nothing about the album.
                await agg.push({ progress: Math.round(((i + 1) / flacs.length) * 100) });
                continue;
              }

              await agg.push({ log: `Converting ${name}…` });
              const proc = Bun.spawn(
                [ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error",
                 "-i", source, "-b:a", "320k", "-map_metadata", "0", target],
                { stdout: "pipe", stderr: "pipe" },
              );
              current = proc;

              await Promise.all([
                drainStream(proc.stdout, data => agg.push(data)),
                drainStream(proc.stderr, data => agg.push(data)),
              ]);
              const code = await proc.exited;
              current = null;

              if (aborted) return;
              if (code !== 0) {
                await agg.push({ error: `ffmpeg failed on ${name} (exit ${code})` });
                return;
              }

              converted++;
              await agg.push({ progress: Math.round(((i + 1) / flacs.length) * 100) });
            }

            await agg.push({ log: `Done — ${converted} converted, ${skipped} skipped` });
            await agg.push({ ok: true });
          } catch (err) {
            await agg.push({ error: err instanceof Error ? err.message : String(err) });
          } finally {
            agg.end();
          }
        })();

        for await (const msg of agg) yield sse({ data: msg });
      },
      { body: t.Object({ path: t.String() }) },
    )

    /**
     * POST /api/files/convert — SSE streaming FLAC → MP3 at 320k CBR.
     *
     * `-map_metadata 0` carries the FLAC's Vorbis comments over to ID3, so a converted
     * track does not arrive untagged. Progress is read from `-progress pipe:1`, which is
     * newline-delimited key=value; ffmpeg's default stats go to stderr separated by
     * carriage returns, which a line-oriented reader would buffer into one enormous line.
     */
    .post(
      "/convert",
      async function*({ body, request }) {
        let source: string;
        try { source = guardPath(body.path); } catch {
          yield sse({ data: { error: "Access denied" } satisfies SSEMsg });
          return;
        }

        if (extname(source).toLowerCase() !== ".flac") {
          yield sse({ data: { error: "Only FLAC files can be converted" } satisfies SSEMsg });
          return;
        }

        const ffmpeg = bins.ffmpeg;
        if (!ffmpeg) {
          yield sse({ data: { error: "ffmpeg is not installed — see System Doctor" } satisfies SSEMsg });
          return;
        }

        const src = Bun.file(source);
        if (!(await src.exists())) {
          yield sse({ data: { error: "Source file no longer exists" } satisfies SSEMsg });
          return;
        }

        const target = source.slice(0, -extname(source).length) + ".mp3";
        if (!body.overwrite && await Bun.file(target).exists()) {
          yield sse({ data: {
            error:    `${basename(target)} already exists.`,
            conflict: true,
          } satisfies SSEMsg });
          return;
        }

        const agg = new StreamAggregator();
        const proc = Bun.spawn(
          [
            ffmpeg, "-hide_banner", "-nostdin", "-y",
            "-i", source,
            "-b:a", "320k", "-map_metadata", "0",
            "-nostats", "-progress", "pipe:1",
            target,
          ],
          { stdout: "pipe", stderr: "pipe" },
        );

        // Without this a client that closes the tab leaves ffmpeg transcoding to completion
        // with nothing consuming its output — and once the aggregator's buffer fills, the
        // producers suspend forever and the subprocess is never reaped.
        request.signal.addEventListener("abort", () => { proc.kill(); agg.end(); }, { once: true });

        void (async () => {
          let totalUs = 0;
          let lastPct = -1;
          try {
            await Promise.all([
              // stdout: progress key=value pairs
              drainStream(proc.stdout, async data => {
                const line = data.log ?? "";
                const us = line.match(/^out_time_us=(\d+)/)?.[1];
                if (us && totalUs > 0) {
                  const pct = Math.min(99, Math.floor((Number(us) / totalUs) * 100));
                  // Emit only on change: ffmpeg reports several times a second and every
                  // duplicate costs a frame the client has to render.
                  if (pct !== lastPct) {
                    lastPct = pct;
                    await agg.push({ progress: pct });
                  }
                }
              }),
              // stderr: banner, the Duration line, and any real error
              drainStream(proc.stderr, async data => {
                const line = data.log ?? "";
                const d = line.match(/Duration:\s*(\d+):(\d\d):(\d\d)\.(\d+)/);
                if (d) {
                  const [, h, m, s, cs] = d;
                  totalUs = ((Number(h) * 3600 + Number(m) * 60 + Number(s)) * 100 + Number(cs)) * 10_000;
                }
                await agg.push({ log: line });
              }),
            ]);

            const code = await proc.exited;
            if (code !== 0) {
              await agg.push({ error: `ffmpeg exited with code ${code}` });
            } else {
              await agg.push({ progress: 100 });
              await agg.push({ log: `Wrote ${basename(target)}` });
              await agg.push({ ok: true });
            }
          } catch (err) {
            await agg.push({ error: err instanceof Error ? err.message : String(err) });
          } finally {
            agg.end();
          }
        })();

        for await (const msg of agg) yield sse({ data: msg });
      },
      { body: t.Object({ path: t.String(), overwrite: t.Optional(t.Boolean()) }) },
    )

    // POST /api/files/copy — SSE streaming copy (rsync or cp fallback)
    .post(
      "/copy",
      async function*({ body, request, set }) {
        let sources: string[];
        let destination: string;
        try {
          sources     = body.sources.map(guardEntry);
          destination = guardPath(body.destination);
        } catch {
          // Refused before anything ran: the last word too, so the client does not take the
          // closed stream for a lost connection with an unknown result.
          yield sse({ data: { error: "Access denied" } satisfies SSEMsg });
          yield sse({ data: { end: true } satisfies SSEMsg });
          return;
        }
        const notFolder = await destinationProblem(destination);
        if (notFolder) {
          set.status = 409;
          yield sse({ data: { error: notFolder } satisfies SSEMsg });
          return;
        }

        const agg = new StreamAggregator();

        // A closed tab used to leave rsync running with nothing consuming its output.
        // The copy loop spawns one process per source, so the listener kills whichever is
        // current rather than a single captured handle.
        //
        // Registered before the first await, and seeded from signal.aborted: a listener
        // added after the client has already gone never fires, so a disconnect during the
        // rsync availability check below would otherwise start the copy anyway.
        let current: Bun.Subprocess | null = null;
        let aborted = request.signal.aborted;
        request.signal.addEventListener("abort", () => {
          aborted = true;
          current?.kill();
          agg.end();
        }, { once: true });

        // Already gone before we began: returning here avoids holding the generator open
        // for an availability probe whose result nothing will use.
        if (aborted) { agg.end(); return; }

        const hasRsync = await commands.isAvailable("rsync");
        // The probe is awaited, so the client may have gone during it.
        if (aborted) { agg.end(); return; }

        void (async () => {
          try {
            /**
             * Whether any source reported a problem.
             *
             * The batch must not end in `ok` when one did. The client treats `ok` as
             * completion -- for a move it clears the cut clipboard, which after a failed
             * cleanup would drop the clipboard while the source is still on disk, so a
             * duplicate is presented as a completed move. Continuing the loop is still
             * right, so this is tracked rather than returned on.
             */
            let hadError = false;

            for (const src of sources) {
              if (aborted) return;
              // Checked again before each: the folder may have gone, or become a file, since.
              const gone = await destinationProblem(destination);
              if (gone) { await agg.push({ error: gone }); return; }
              // Same stale-clipboard case as move: name the missing file rather than
              // letting rsync report it as an opaque exit code.
              if (!(await stat(src).catch(() => null))) {
                hadError = true;
                await agg.push({ error: `Source no longer exists, skipped: ${src}` });
                continue;
              }
              const args = hasRsync && bins.rsync
                ? [bins.rsync, "-av", src, destination]
                : [bins.cp ?? "cp", "-rv", src, destination];
              const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
              current = proc;
              await Promise.all([
                drainStream(proc.stdout, data => agg.push(data)),
                drainStream(proc.stderr, data => agg.push(data)),
              ]);
              const code = await proc.exited;
              current = null;
              if (aborted) return;
              if (code !== 0) {
                await agg.push({ error: `Copy failed with exit code ${code}` });
                return;
              }
            }
            // Checked here as well as in the loop: an empty sources array never enters
            // the loop, so without this an aborted request would still report success.
            if (!aborted && !hadError) await agg.push({ ok: true });
          } catch (err) {
            await agg.push({ error: err instanceof Error ? err.message : String(err) });
          } finally {
            // The last word, after any errors for single sources: the client knows the
            // operation is over, rather than guessing from the stream closing.
            if (!aborted) await agg.push({ end: true });
            agg.end();
          }
        })();

        for await (const msg of agg) yield sse({ data: msg });
      },
      { body: t.Object({ sources: t.Array(t.String()), destination: t.String() }) },
    )

    // POST /api/files/move — SSE streaming move (same-device: mv; cross-device: rsync/cp+rm)
    .post(
      "/move",
      async function*({ body, request, set }) {
        let sources: string[];
        let destination: string;
        try {
          sources     = body.sources.map(guardEntry);
          destination = guardPath(body.destination);
        } catch {
          // Refused before anything ran: the last word too, so the client does not take the
          // closed stream for a lost connection with an unknown result.
          yield sse({ data: { error: "Access denied" } satisfies SSEMsg });
          yield sse({ data: { end: true } satisfies SSEMsg });
          return;
        }
        const notFolder = await destinationProblem(destination);
        if (notFolder) {
          set.status = 409;
          yield sse({ data: { error: notFolder } satisfies SSEMsg });
          return;
        }

        const agg = new StreamAggregator();

        // The move loop spawns up to three different processes per source — mv on the
        // same device, otherwise rsync or cp followed by a remove — so the listener kills
        // whichever is current rather than one captured handle.
        // Seeded from signal.aborted for the same reason as copy: a listener added after
        // the client has gone never fires.
        let current: Bun.Subprocess | null = null;
        let aborted = request.signal.aborted;
        request.signal.addEventListener("abort", () => {
          aborted = true;
          current?.kill();
          agg.end();
        }, { once: true });

        // Already gone before the worker starts — matches the copy path.
        if (aborted) { agg.end(); return; }

        void (async () => {
          try {
            /**
             * Whether any source reported a problem.
             *
             * The batch must not end in `ok` when one did. The client treats `ok` as
             * completion -- for a move it clears the cut clipboard, which after a failed
             * cleanup would drop the clipboard while the source is still on disk, so a
             * duplicate is presented as a completed move. Continuing the loop is still
             * right, so this is tracked rather than returned on.
             */
            let hadError = false;

            for (const src of sources) {
              if (aborted) return;
              // Checked again before each: the folder may have gone, or become a file, since.
              const gone = await destinationProblem(destination);
              if (gone) { await agg.push({ error: gone }); return; }
              const [srcStat, destStat] = await Promise.all([
                stat(src).catch(() => null),
                stat(destination).catch(() => null),
              ]);

              // A clipboard can outlive the files it names: the entry was moved from
              // another tab, or a previous paste already moved it. Without this the source
              // falls through to rsync, which reports the truth as "exit code 23" and, with
              // the batch abandoned, leaves the remaining items silently unmoved.
              if (!srcStat) {
                hadError = true;
                await agg.push({ error: `Source no longer exists, skipped: ${src}` });
                continue;
              }

              const sameDev = destStat && srcStat.dev === destStat.dev;

              // `current` is null while stat() above is pending, so an abort during it
              // leaves nothing to kill — the guard has to be here, not only in the listener.
              if (aborted) return;

              if (sameDev && bins.mv) {
                // Same device — instant atomic move
                const proc = Bun.spawn([bins.mv, "-v", src, destination], { stdout: "pipe", stderr: "pipe" });
                current = proc;
                await Promise.all([
                  drainStream(proc.stdout, data => agg.push(data)),
                  drainStream(proc.stderr, data => agg.push(data)),
                ]);
                const code = await proc.exited;
                current = null;
                if (aborted) return;
                if (code !== 0) {
                  await agg.push({ error: `Move failed with exit code ${code}` });
                  return;
                }
              } else {
                // Cross-device — rsync --remove-source-files, or cp + rm fallback
                const hasRsync = await commands.isAvailable("rsync");
                if (hasRsync && bins.rsync) {
                  if (aborted) return;
                  const proc = Bun.spawn([bins.rsync, "-av", "--remove-source-files", src, destination], { stdout: "pipe", stderr: "pipe" });
                  current = proc;
                  await Promise.all([
                    drainStream(proc.stdout, data => agg.push(data)),
                    drainStream(proc.stderr, data => agg.push(data)),
                  ]);
                  const code = await proc.exited;
                current = null;
                if (aborted) return;
                  if (code !== 0) {
                    await agg.push({ error: `Move failed with exit code ${code}` });
                    return;
                  }
                  // rsync --remove-source-files deletes the files it transferred but leaves
                  // the directory tree behind, so this clears the leftovers. When the source
                  // is a single file there is nothing left at all: without `force` that is an
                  // ENOENT, reported as "cleanup failed" on a move that fully succeeded.
                  try {
                    await rm(src, { recursive: true, force: true });
                    await agg.push({ log: `Removed source: ${src}` });
                  } catch (cleanErr) {
                    // A genuine failure (permissions, busy mount) leaves a duplicate: present
                    // at the destination and still at the source. Report it and carry on —
                    // returning here abandoned every remaining item in a multi-file move,
                    // under a message that says the move succeeded.
                    hadError = true;
                    await agg.push({ error: `Move succeeded but source cleanup failed: ${cleanErr instanceof Error ? cleanErr.message : String(cleanErr)}` });
                  }
                } else {
                  // cp then rm fallback
                  const cpArgs = [bins.cp ?? "cp", "-rv", src, destination];
                  if (aborted) return;
                  const cpProc = Bun.spawn(cpArgs, { stdout: "pipe", stderr: "pipe" });
                  current = cpProc;
                  await Promise.all([
                    drainStream(cpProc.stdout, data => agg.push(data)),
                    drainStream(cpProc.stderr, data => agg.push(data)),
                  ]);
                  const cpCode = await cpProc.exited;
                  current = null;
                  if (aborted) return;
                  if (cpCode !== 0) {
                    await agg.push({ error: `Copy phase failed with exit code ${cpCode}` });
                    return;
                  }
                  // No `force` here: cp leaves the source in place, so this rm is the
                  // step that performs the move, and a missing path would be a real fault.
                  // Guarded all the same -- unhandled it reached the batch catch, whose
                  // finally ended the stream and took the remaining sources with it.
                  try {
                    await rm(src, { recursive: true });
                    await agg.push({ log: `Removed source: ${src}` });
                  } catch (cleanErr) {
                    hadError = true;
                    await agg.push({ error: `Move succeeded but source cleanup failed: ${cleanErr instanceof Error ? cleanErr.message : String(cleanErr)}` });
                  }
                }
              }
            }
            // Checked here as well as in the loop: an empty sources array never enters
            // the loop, so without this an aborted request would still report success.
            if (!aborted && !hadError) await agg.push({ ok: true });
          } catch (err) {
            await agg.push({ error: err instanceof Error ? err.message : String(err) });
          } finally {
            // The last word, after any errors for single sources: the client knows the
            // operation is over, rather than guessing from the stream closing.
            if (!aborted) await agg.push({ end: true });
            agg.end();
          }
        })();

        for await (const msg of agg) yield sse({ data: msg });
      },
      { body: t.Object({ sources: t.Array(t.String()), destination: t.String() }) },
    )

    // GET /api/files/size?path= — folder/file size via du
    .get(
      "/size",
      async ({ query, set }) => {
        let resolved: string;
        try { resolved = guardPath(query.path); } catch { return forbidden(); }
        if (!bins.du) {
          set.status = 501;
          return { error: "du not available on this system" };
        }
        try {
          const proc = Bun.spawn([bins.du, "-sh", resolved], { stdout: "pipe", stderr: "pipe" });
          const [out, errText, exitCode] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
          ]);
          if (exitCode !== 0) {
            set.status = 500;
            return { error: errText.trim() || `du exited with code ${exitCode}` };
          }
          // du -sh output: "1.5G\t/path"
          const size = out.split("\t")[0]?.trim() ?? "unknown";
          return { size };
        } catch (e) {
          set.status = 500;
          return { error: e instanceof Error ? e.message : "Failed to calculate size" };
        }
      },
      { query: t.Object({ path: t.String() }) },
    )

    // GET /api/files/config — returns file browser configuration
    .get("/config", async () => {
      const [startPath, persistRaw, lastPath, bookmarks] = await Promise.all([
        SettingsStore.get("files_start_path"),
        SettingsStore.get("files_persist_last_path"),
        SettingsStore.get("files_last_path"),
        storedBookmarks(),
      ]);

      return {
        startPath:       startPath       ?? "",
        persistLastPath: (persistRaw     ?? "0") === "1",
        lastPath:        lastPath        ?? "",
        bookmarks,
      };
    })

    // PATCH /api/files/config — update file browser configuration (all fields optional)
    // Saves run one at a time: what the bookmark check read is then still what is stored
    // when the list is written, so an overlapping save cannot put a removed entry back.
    .patch("/config", ({ body, set: s }) => inConfigTurn(async () => {
      // Everything is checked before anything is written: a refused save changes nothing.
      // Empty string resets a path to default — only validate non-empty ones.
      for (const key of ["startPath", "lastPath"] as const) {
        const path = body[key];
        if (!path) continue;
        try { guardPath(path); } catch { s.status = 400; return { error: `${key} is outside the allowed root` }; }
      }
      if (body.bookmarks !== undefined) {
        // Only a path not already stored is checked. The list is saved whole, so checking the
        // stored ones too would refuse every change, the removal of a bad one included, once
        // two of them no longer resolve (files.root narrowed, a folder gone). Keeping one
        // grants nothing: opening it goes through the path guard like any other path.
        const refused = body.bookmarks.filter((bm) => {
          try { guardPath(bm.path); return false; } catch { return true; }
        });
        // The stored list is read only when it can make a difference, so a list of allowed
        // paths can still replace one that cannot be read.
        if (refused.length > 0) {
          const stored = new Set((await storedBookmarks()).map(b => b.path));
          const bad = refused.find(bm => !stored.has(bm.path));
          if (bad) { s.status = 400; return { error: `Bookmark path "${bad.path}" is outside the allowed root` }; }
        }
      }

      const tasks: Promise<void>[] = [];
      if (body.startPath !== undefined) tasks.push(SettingsStore.set("files_start_path", body.startPath));
      if (body.persistLastPath !== undefined) {
        tasks.push(SettingsStore.set("files_persist_last_path", body.persistLastPath ? "1" : "0"));
      }
      if (body.lastPath !== undefined) tasks.push(SettingsStore.set("files_last_path", body.lastPath));
      if (body.bookmarks !== undefined) tasks.push(SettingsStore.set("files_bookmarks", JSON.stringify(body.bookmarks)));

      await Promise.all(tasks);
      return { ok: true };
    }), {
      body: t.Object({
        startPath:       t.Optional(t.String()),
        persistLastPath: t.Optional(t.Boolean()),
        lastPath:        t.Optional(t.String()),
        bookmarks:       t.Optional(t.Array(t.Object({
          name: t.String(),
          path: t.String(),
        }))),
      }),
    })

    // One bookmark at a time, applied to the list as stored: a browser holding an older
    // list (another tab has changed it, or an answer was lost) then undoes nothing. Each
    // answers with the list as it now is.
    .post("/config/bookmarks", ({ body, set: s }) => inConfigTurn(async () => {
      const stored = await storedBookmarks();
      if (stored.some(b => b.path === body.path)) return { bookmarks: stored };
      try { guardPath(body.path); } catch { s.status = 400; return { error: `Bookmark path "${body.path}" is outside the allowed root` }; }
      return saveBookmarks([...stored, { name: body.name, path: body.path }]);
    }), { body: bookmarkBody })

    // Rename. One that is gone by now stays gone.
    .patch("/config/bookmarks", ({ body }) => inConfigTurn(async () => {
      const stored = await storedBookmarks();
      return saveBookmarks(stored.map(b => b.path === body.path ? { ...b, name: body.name } : b));
    }), { body: storedBookmarkBody })

    .delete("/config/bookmarks", ({ query }) => inConfigTurn(async () => {
      const stored = await storedBookmarks();
      return saveBookmarks(stored.filter(b => b.path !== query.path));
    }), { query: t.Object({ path: t.String() }) });
}
