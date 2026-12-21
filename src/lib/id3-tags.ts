import fs from "node:fs";
import { dirname, join } from "node:path";
import NodeID3 from "node-id3";
import { parseFile } from "music-metadata";

/**
 * The ID3 tag editor's view of an MP3: the frames it reads and writes, by the names the API
 * uses, and the rules for writing them.
 *
 * Read through node-id3 rather than music-metadata, which the preview uses: an editor must
 * show what is in the frames it will write back, not music-metadata's normalised reading of
 * them, or a save would quietly rewrite values the user never touched.
 */

/** Text frames the editor exposes: API field name → node-id3 tag name (frame). */
export const ID3_TEXT_FIELDS = {
  title:       "title",          // TIT2
  artist:      "artist",         // TPE1
  album:       "album",          // TALB
  albumArtist: "performerInfo",  // TPE2, which every player reads as the album artist
  year:        "year",           // TYER
  trackNumber: "trackNumber",    // TRCK, "3" or "3/12"
  discNumber:  "partOfSet",      // TPOS, "1" or "1/2"
  genre:       "genre",          // TCON
  composer:    "composer",       // TCOM
  lyricist:    "textWriter",     // TEXT
  conductor:   "conductor",      // TPE3
  publisher:   "publisher",      // TPUB
  copyright:   "copyright",      // TCOP
  bpm:         "bpm",            // TBPM
} as const satisfies Record<string, keyof NodeID3.Tags>;

export type Id3TextField = keyof typeof ID3_TEXT_FIELDS;

/** Every field the editor reads and writes: the text frames, the comment and the lyrics. */
export type Id3Field = Id3TextField | "comment" | "lyrics";

/** What GET /api/files/audio-tags answers: every field as a string, "" when absent. */
export type Id3EditableTags = Record<Id3Field, string> & {
  /** The embedded front cover, if any; its bytes are served by /api/files/audio-art. */
  art: { mime: string; size: number } | null;
};

/** A change to apply: undefined leaves a frame alone, "" removes it. */
export type Id3TagChanges = Partial<Record<Id3Field, string>>;

/** Artwork types written. ID3v2.3 names these two as the ones readers should expect. */
export const ART_TYPES = ["image/jpeg", "image/png"] as const;
export type ArtType = (typeof ART_TYPES)[number];

/** Large enough for any real cover; the whole MP3 is rewritten in memory on each change. */
export const ART_MAX_BYTES = 10 * 1024 * 1024;

/** Language written for a new comment or lyrics frame (ISO-639-2). */
const DEFAULT_LANGUAGE = "eng";

/** "3" or "3/12": a position, optionally of a total, both from 1. */
const POSITION_RE = /^([1-9]\d{0,3})(?:\/([1-9]\d{0,3}))?$/;

/**
 * Why a change cannot be written, or null when it can.
 *
 * The route's schema already holds every field to its shape; this adds what a pattern cannot
 * say, that a track or disc cannot come after the last one.
 */
export function invalidChange(changes: Id3TagChanges): string | null {
  for (const [field, label] of [["trackNumber", "Track"], ["discNumber", "Disc"]] as const) {
    const value = changes[field];
    if (!value) continue;
    const m = POSITION_RE.exec(value);
    if (!m) return `${label} must be a number, or a number and a total like 3/12`;
    if (m[2] !== undefined && Number(m[1]) > Number(m[2])) {
      return `${label} ${m[1]} is past the total of ${m[2]}`;
    }
  }
  return null;
}

/** The type the bytes declare, or null for anything but a JPEG or a PNG. */
export function sniffArtType(bytes: Uint8Array): ArtType | null {
  const at = (...sig: number[]) => sig.every((b, i) => bytes[i] === b);
  if (at(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0xff, 0xd8, 0xff)) return "image/jpeg";
  return null;
}

/**
 * Run `rewrite` on a copy of `file`, and write the result over the original only if it worked.
 *
 * node-id3 truncates the file it is given and then writes it back, so a failure part-way (a
 * full disk, a file too large to hold) would leave the audio cut short. On a copy beside the
 * original, the same failure costs nothing: the copy is deleted and the original is untouched.
 *
 * The finished bytes then go into the original in place, not by renaming the copy over it, so
 * it stays the same file: its ACLs, extended attributes, owner, mode and hard links are all
 * as they were, and a second name for it shows the new tags too. The copy stays until that
 * write is done. Should the write fail (a nearly full disk needs room for the copy and the
 * new file at once), the original bytes are put back, which always fits: the write had just
 * freed them. Only if they cannot be put back either is the copy kept, and its path reported.
 * What an in-place write does not have is a rename's atomicity: a crash during it leaves a
 * cut-short file, as a plain in-place edit always could. A symlinked path is followed.
 *
 * The copy is made beside the file, so the folder must be writable and have room for a second
 * whole copy; a read-only folder around a writable file is refused, with the system's message.
 * A write that failed before touching the file leaves no copy behind. One that is finished but
 * cannot clear its copy is still a success: the cleanup is reported to the log.
 *
 * The file is rewritten under any reader that already has it open, so a download in progress
 * while its tags are saved can come out short or garbled, and is simply fetched again. A
 * stable snapshot for readers would cost a copy per download, for a rare overlap.
 *
 * node-id3 keeps one picture per file (0.2.9 reads and writes a single APIC frame), so any
 * rewrite here, a title edit included, leaves one picture: the one it read.
 */
function rewriteStaged<T>(file: string, rewrite: (staged: string) => T): T {
  const target = fs.realpathSync(file);
  // Not built from the file's name: a name near the filesystem's limit has no room for a suffix.
  const staged = join(dirname(target), `.${crypto.randomUUID()}.id3tmp`);
  const original = fs.readFileSync(target);
  const mode = fs.statSync(target).mode & 0o7777;
  let result: T;
  let rewritten: Buffer;
  try {
    // Private from the first byte: nobody else has any business reading a half-made copy.
    fs.writeFileSync(staged, original, { flag: "wx", mode: 0o600 });
    result = rewrite(staged);
    rewritten = fs.readFileSync(staged);
  } catch (err) {
    discard(staged);
    throw err;
  }
  try {
    fs.writeFileSync(target, rewritten);
  } catch (err) {
    if (!intact(target, original)) {
      try {
        fs.writeFileSync(target, original);
      } catch {
        // Neither the new bytes nor the old ones fit back: the copy is all that is left whole.
        throw new Error(`Could not write ${target}, and could not put it back; the finished copy is at ${staged}`);
      }
    }
    keepMode(target, mode);
    discard(staged);
    throw err;
  }
  // The write is done: whatever happens to the copy from here on is housekeeping, not a failure.
  keepMode(target, mode);
  discard(staged);
  return result;
}

/** Whether `file` still holds exactly `bytes`, so a failed write never reached it. */
function intact(file: string, bytes: Buffer): boolean {
  try {
    return fs.readFileSync(file).equals(bytes);
  } catch {
    return false;
  }
}

/** Put back the permission bits an in-place write can clear (setuid, setgid, sticky). */
function keepMode(file: string, mode: number): void {
  try {
    if ((fs.statSync(file).mode & 0o7777) !== mode) fs.chmodSync(file, mode);
  } catch (err) {
    console.warn(`Could not restore the mode of ${file}:`, err);
  }
}

/** Remove a staged copy; one that cannot be removed is reported, not raised, so it cannot mask the outcome. */
function discard(staged: string): void {
  try {
    fs.rmSync(staged, { force: true });
  } catch (err) {
    console.warn(`Could not remove the staged copy ${staged}:`, err);
  }
}

/** A node-id3 result: true, or the error it returned instead of throwing. */
function check(result: true | Error): void {
  if (result instanceof Error) throw result;
  if (result !== true) throw new Error("Failed to write tags");
}

/**
 * The editable tags of `file`.
 *
 * A file tagged as ID3v2.4 keeps its date in TDRC, not v2.3's TYER, so the year falls back to
 * that. A genre stored the ID3v1 way, as "(17)", is shown by name through music-metadata,
 * which knows the list; one that is already a name needs no second read of the file.
 */
export async function readEditableTags(file: string): Promise<Id3EditableTags> {
  const tags = NodeID3.read(file, { noRaw: true });
  const text = (name: keyof NodeID3.Tags): string => {
    const value = tags[name];
    return typeof value === "string" ? value.trim() : "";
  };

  const out = Object.fromEntries(
    (Object.entries(ID3_TEXT_FIELDS) as [Id3TextField, keyof NodeID3.Tags][]).map(([field, name]) => [field, text(name)]),
  ) as Record<Id3TextField, string>;

  if (!out.year) {
    const recorded = /^\d{4}/.exec(text("recordingTime"));
    if (recorded) out.year = recorded[0];
  }
  if (/^\(\d+\)/.test(out.genre)) {
    const named = await parseFile(file, { skipCovers: true }).then(p => p.common.genres?.[0], () => undefined);
    if (named) out.genre = named;
  }

  const image = typeof tags.image === "object" ? tags.image : undefined;
  return {
    ...out,
    comment: tags.comment?.text ?? "",
    lyrics:  tags.unsynchronisedLyrics?.text ?? "",
    art: image?.imageBuffer?.length ? { mime: image.mime, size: image.imageBuffer.length } : null,
  };
}

/**
 * Apply `changes` to `file`'s tag, leaving every frame not named alone.
 *
 * node-id3's update() merges into the tag on disk, so embedded art and frames this editor does
 * not show survive. An empty value drops its frame: node-id3 writes no frame for an empty
 * string or an empty comment.
 *
 * A changed year also drops a v2.4 TDRC date that disagrees with it. node-id3 writes v2.3 but
 * carries v2.4 frames over, and a reader that prefers TDRC would go on showing the old year.
 *
 * @returns the fields written.
 */
export function writeTagChanges(file: string, changes: Id3TagChanges): string[] {
  const update: NodeID3.Tags & Record<string, unknown> = {};
  const written: string[] = [];
  let current: NodeID3.Tags | null = null;
  const existing = () => (current ??= NodeID3.read(file, { noRaw: true }));

  for (const [field, name] of Object.entries(ID3_TEXT_FIELDS) as [Id3TextField, keyof NodeID3.Tags][]) {
    const value = changes[field];
    if (value === undefined) continue;
    (update as Record<string, unknown>)[name] = value.trim();
    written.push(field);
  }

  if (changes.year !== undefined) {
    const recorded = existing().recordingTime;
    // Keyed by frame id: update() passes unknown keys through as frames, and "" removes one.
    if (recorded && !recorded.startsWith(changes.year.trim() || "\u0000")) update.TDRC = "";
  }
  // Kept as typed, line breaks and all, unless there is nothing in it but space.
  const body = (value: string) => (value.trim() ? value : "");
  if (changes.comment !== undefined) {
    update.comment = { language: existing().comment?.language || DEFAULT_LANGUAGE, text: body(changes.comment) };
    written.push("comment");
  }
  if (changes.lyrics !== undefined) {
    update.unsynchronisedLyrics = {
      language: existing().unsynchronisedLyrics?.language || DEFAULT_LANGUAGE,
      text: body(changes.lyrics),
    };
    written.push("lyrics");
  }

  if (written.length > 0) rewriteStaged(file, staged => check(NodeID3.update(update, staged)));
  return written;
}

/** Make `bytes` (already sniffed as `mime`) the file's front cover, replacing any artwork. */
export function writeArt(file: string, bytes: Uint8Array, mime: ArtType): void {
  rewriteStaged(file, staged => check(NodeID3.update({
    image: { mime, type: { id: 3, name: "front cover" }, description: "", imageBuffer: Buffer.from(bytes) },
  }, staged)));
}

/**
 * Remove the file's artwork, every other frame kept.
 *
 * The same read-modify-write update() does, with the picture frame left out: update() itself
 * has no way to say "remove", only "replace".
 *
 * @returns whether there was artwork to remove.
 */
export function removeArt(file: string): boolean {
  const raw = NodeID3.read(file, { onlyRaw: true }) as Record<string, unknown>;
  if (!("APIC" in raw)) return false;
  delete raw.APIC;
  rewriteStaged(file, staged => check(NodeID3.write(raw as NodeID3.Tags, staged)));
  return true;
}
