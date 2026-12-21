import { test, expect, describe, beforeAll, afterAll, afterEach, spyOn } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, copyFileSync, readFileSync, writeFileSync, readdirSync, chmodSync, statSync, linkSync, symlinkSync, lstatSync } from "node:fs";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import NodeID3 from "node-id3";
import { parseFile } from "music-metadata";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { TEST_JWT, loginAs } from "./helpers";

/**
 * The ID3 tag editor's routes: reading an MP3's frames, writing them back, and replacing or
 * removing its artwork. Every test works on its own copy of tests/fixtures/tagged.mp3, a real
 * ID3v2.3 file made by ffmpeg, and checks the result through music-metadata as well — the
 * reader the preview uses — so a frame written under the wrong id would show up here.
 */

const app = createApp(TEST_JWT);
let cookie: string;
let root: string;
let copies = 0;

/** A 1×1 PNG and the smallest JPEG header that sniffs as one. */
const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a5f5b0b40000000049454e44ae426082",
  "hex",
);
const JPEG = Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex");

beforeAll(async () => {
  cookie = await loginAs();
  root = realpathSync(mkdtempSync(join(tmpdir(), "anpan-tags-")));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

let restoreRoot: (() => void) | null = null;
afterEach(() => { restoreRoot?.(); restoreRoot = null; });

/** A fresh copy of the fixture, so no test sees another's writes. */
function freshMp3(): string {
  const path = join(root, `track-${++copies}.mp3`);
  copyFileSync(join(import.meta.dir, "fixtures", "tagged.mp3"), path);
  return path;
}

async function call(method: string, route: string, init: { query?: string; json?: unknown; form?: FormData } = {}) {
  const url = `http://localhost/api/files/${route}${init.query ? `?path=${encodeURIComponent(init.query)}` : ""}`;
  const headers: Record<string, string> = { cookie };
  let body: BodyInit | undefined;
  if (init.json !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(init.json); }
  if (init.form) body = init.form;
  const res = await app.handle(new Request(url, { method, headers, body }));
  return { status: res.status, body: await res.json().catch(() => null) as Record<string, unknown> | null, res };
}

const readTags = (path: string) => call("GET", "audio-tags", { query: path });
const writeTags = (path: string, tags: Record<string, string>) => call("POST", "audio-tags", { json: { path, ...tags } });

function artForm(path: string, bytes: Uint8Array, type: string): FormData {
  const form = new FormData();
  form.append("path", path);
  form.append("file", new File([new Uint8Array(bytes)], "cover", { type }));
  return form;
}

describe("GET /api/files/audio-tags", () => {
  test("reads the fixture's frames as the editor shows them", async () => {
    const { status, body } = await readTags(freshMp3());
    expect(status).toBe(200);
    expect(body).toMatchObject({
      title: "Fixture Song",
      artist: "Anpan Band",
      album: "Test Album",
      albumArtist: "Various",
      year: "2026",
      trackNumber: "3/12",
      discNumber: "",
      genre: "Lo-fi",
      composer: "",
      comment: "",
      lyrics: "",
      art: null,
    });
  });

  test("refuses a file that is not an MP3, one that is missing, and one outside the root", async () => {
    const txt = join(root, "notes.txt");
    writeFileSync(txt, "not audio");
    expect((await readTags(txt)).status).toBe(422);
    expect((await readTags(join(root, "missing.mp3"))).status).toBe(404);

    const inside = mkdtempSync(join(root, "inside-"));
    const spy = spyOn(config, "filesRoot", "get").mockReturnValue(inside);
    restoreRoot = () => spy.mockRestore();
    expect((await readTags(freshMp3())).status).toBe(403);
  });

  test("a name ending in .mp3 that is a link to another kind of file is refused by every tag route", async () => {
    const real = join(root, "notes-alias.txt");
    writeFileSync(real, "not audio");
    const alias = join(root, "alias.mp3");
    symlinkSync(real, alias);
    expect((await readTags(alias)).status).toBe(422);
    expect((await writeTags(alias, { title: "x" })).status).toBe(422);
    expect((await call("PUT", "audio-art", { form: artForm(alias, PNG, "image/png") })).status).toBe(422);
    expect((await call("DELETE", "audio-art", { query: alias })).status).toBe(422);
    expect(readFileSync(real, "utf8")).toBe("not audio");

    // A link to a real MP3 under another name is still an MP3.
    const link = join(root, "link-to-real.mp3");
    const target = freshMp3();
    symlinkSync(target, link);
    expect((await writeTags(link, { title: "Through a link" })).status).toBe(200);
    // The target holds the tags, and the link is still a link rather than a copy that replaced it.
    expect(NodeID3.read(target).title).toBe("Through a link");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  test("an ID3v2.4 date (TDRC) stands in for the year, and a new year replaces it", async () => {
    // Rebuild the fixture's audio under a v2.4 tag holding nothing but TDRC.
    const tagged = readFileSync(freshMp3());
    const tagSize = ((tagged[6]! & 0x7f) << 21) | ((tagged[7]! & 0x7f) << 14) | ((tagged[8]! & 0x7f) << 7) | (tagged[9]! & 0x7f);
    const audio = tagged.subarray(10 + tagSize);
    const text = Buffer.concat([Buffer.from([0x03]), Buffer.from("2019-05-01")]);
    const syncsafe = (n: number) => Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
    const frame = Buffer.concat([Buffer.from("TDRC"), syncsafe(text.length), Buffer.from([0, 0]), text]);
    const header = Buffer.concat([Buffer.from("ID3"), Buffer.from([4, 0, 0]), syncsafe(frame.length)]);
    const path = join(root, "v24.mp3");
    writeFileSync(path, Buffer.concat([header, frame, audio]));

    expect((await readTags(path)).body?.year).toBe("2019");

    expect((await writeTags(path, { year: "2021" })).status).toBe(200);
    expect((await readTags(path)).body?.year).toBe("2021");
    // Not left behind to contradict TYER for a reader that prefers the v2.4 frame.
    expect(NodeID3.read(path, { onlyRaw: true })).not.toHaveProperty("TDRC");
    expect((await parseFile(path)).common.year).toBe(2021);
  });
});

describe("POST /api/files/audio-tags", () => {
  test("writes every field, readable back and by music-metadata", async () => {
    const path = freshMp3();
    const tags = {
      title: "New Title", artist: "New Artist", album: "New Album", albumArtist: "Album Artist",
      year: "1999", trackNumber: "4/10", discNumber: "1/2", genre: "Jazz", composer: "Composer",
      lyricist: "Lyricist", conductor: "Conductor", publisher: "Label", copyright: "1999 Label",
      bpm: "120", comment: "A comment", lyrics: "Line one\nLine two",
    };
    const { status, body } = await writeTags(path, tags);
    expect(status).toBe(200);
    expect((body?.written as string[]).sort()).toEqual(Object.keys(tags).sort());

    expect((await readTags(path)).body).toMatchObject({ ...tags, art: null });

    const { common } = await parseFile(path);
    expect(common).toMatchObject({
      title: "New Title", artist: "New Artist", album: "New Album", albumArtist: "Album Artist",
      year: 1999, genres: ["Jazz"], composers: ["Composer"], lyricists: ["Lyricist"],
      conductors: ["Conductor"], labels: ["Label"], copyright: "1999 Label", bpm: 120,
      trackNumber: 4, trackTotal: 10, discNumber: 1, discTotal: 2,
    });
    expect(common.comments?.[0]?.text).toBe("A comment");
    expect(common.lyrics?.[0]?.text).toBe("Line one\nLine two");
  });

  test("an empty value removes a frame; one left out is left alone", async () => {
    const path = freshMp3();
    expect((await writeTags(path, { comment: "keep me", lyrics: "la" })).status).toBe(200);
    expect((await writeTags(path, { album: "", comment: "  ", trackNumber: "" })).status).toBe(200);

    const { body } = await readTags(path);
    expect(body).toMatchObject({ title: "Fixture Song", album: "", trackNumber: "", comment: "", lyrics: "la" });
    expect(NodeID3.read(path, { onlyRaw: true })).not.toHaveProperty("TALB");
  });

  test("refuses malformed numbers and a position past its total", async () => {
    const path = freshMp3();
    const bads: Record<string, string>[] = [{ year: "20x6" }, { year: "99" }, { trackNumber: "0" }, { trackNumber: "3/" }, { discNumber: "a/2" }, { bpm: "-5" }];
    for (const bad of bads) {
      expect((await writeTags(path, bad)).status).toBe(422);
    }
    const past = await writeTags(path, { trackNumber: "13/12" });
    expect(past.status).toBe(422);
    expect(past.body?.error).toBe("Track 13 is past the total of 12");
    expect((await writeTags(path, { discNumber: "3/2" })).status).toBe(422);
    // Nothing was written by any of them.
    expect((await readTags(path)).body).toMatchObject({ year: "2026", trackNumber: "3/12", discNumber: "" });
  });

  test("an empty request and a non-MP3 are refused", async () => {
    expect((await writeTags(freshMp3(), {})).status).toBe(422);
    const flac = join(root, "song.flac");
    writeFileSync(flac, "fLaC");
    expect((await writeTags(flac, { title: "x" })).status).toBe(422);
  });
});

describe("artwork", () => {
  test("PUT replaces the artwork with a PNG, served back as one; the tags survive", async () => {
    const path = freshMp3();
    const put = await call("PUT", "audio-art", { form: artForm(path, PNG, "image/png") });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ ok: true, art: { mime: "image/png", size: PNG.length } });

    const art = await call("GET", "audio-art", { query: path });
    expect(art.res.headers.get("content-type")).toBe("image/png");
    expect((await readTags(path)).body).toMatchObject({ title: "Fixture Song", trackNumber: "3/12", art: { mime: "image/png", size: PNG.length } });

    // A JPEG then takes its place rather than sitting beside it.
    expect((await call("PUT", "audio-art", { form: artForm(path, JPEG, "image/jpeg") })).status).toBe(200);
    const { common } = await parseFile(path);
    expect(common.picture).toHaveLength(1);
    expect(common.picture?.[0]?.format).toBe("image/jpeg");
  });

  test("the cover is not cached without asking, so a replaced one shows when the preview reopens", async () => {
    const path = freshMp3();
    await call("PUT", "audio-art", { form: artForm(path, PNG, "image/png") });
    const { res } = await call("GET", "audio-art", { query: path });
    expect(res.headers.get("cache-control")).toBe("private, no-cache");
  });

  test("writing tags afterwards keeps the artwork", async () => {
    const path = freshMp3();
    await call("PUT", "audio-art", { form: artForm(path, PNG, "image/png") });
    expect((await writeTags(path, { title: "Retitled", composer: "Someone" })).status).toBe(200);
    expect((await readTags(path)).body).toMatchObject({ title: "Retitled", art: { mime: "image/png" } });
  });

  test("bytes that are not a JPEG or PNG are refused, whatever they are labelled", async () => {
    const path = freshMp3();
    const res = await call("PUT", "audio-art", { form: artForm(path, new TextEncoder().encode("<svg></svg>"), "image/png") });
    expect(res.status).toBe(422);
    expect((await readTags(path)).body?.art).toBeNull();
  });

  test("DELETE removes the artwork and nothing else, and says when there was none", async () => {
    const path = freshMp3();
    await call("PUT", "audio-art", { form: artForm(path, PNG, "image/png") });

    const del = await call("DELETE", "audio-art", { query: path });
    expect(del.status).toBe(200);
    expect(del.body).toMatchObject({ ok: true, removed: true });
    expect((await call("GET", "audio-art", { query: path })).status).toBe(404);
    expect((await readTags(path)).body).toMatchObject({ title: "Fixture Song", albumArtist: "Various", trackNumber: "3/12", art: null });

    expect((await call("DELETE", "audio-art", { query: path })).body).toMatchObject({ removed: false });
  });
});

describe("a rewrite is staged beside the file", () => {
  /** Staged copies carry this suffix; none may be left in the folder. */
  const leftovers = () => readdirSync(root).filter(n => n.endsWith(".id3tmp"));

  test("a write that dies half-way leaves the original byte for byte, and no copy behind", async () => {
    const path = freshMp3();
    const before = Buffer.from(await Bun.file(path).arrayBuffer());
    // node-id3 truncates the file it is given before it writes: here the disk "fills" right after.
    const update = spyOn(NodeID3, "update").mockImplementation(((_tags: unknown, file: string) => {
      writeFileSync(file, "");
      return new Error("ENOSPC: no space left on device");
    }) as typeof NodeID3.update);
    try {
      const { status } = await writeTags(path, { title: "Never lands" });
      expect(status).toBe(500);
    } finally {
      update.mockRestore();
    }
    expect(Buffer.from(await Bun.file(path).arrayBuffer()).equals(before)).toBe(true);
    expect(leftovers()).toEqual([]);
  });

  test("a name close to the filesystem's limit still has room for the copy", async () => {
    const path = join(root, `${"a".repeat(239)}.mp3`);   // 243 bytes: 255 is the most a name may be
    copyFileSync(join(import.meta.dir, "fixtures", "tagged.mp3"), path);
    expect((await writeTags(path, { title: "Long name" })).status).toBe(200);
    expect((await readTags(path)).body?.title).toBe("Long name");
    expect(leftovers()).toEqual([]);
  });

  test("a successful write keeps the file's mode and leaves no copy behind", async () => {
    const path = freshMp3();
    chmodSync(path, 0o640);
    expect((await writeTags(path, { title: "Staged" })).status).toBe(200);
    expect(statSync(path).mode & 0o777).toBe(0o640);
    expect((await readTags(path)).body?.title).toBe("Staged");
    expect(leftovers()).toEqual([]);
  });

  // Root writes to a read-only file anyway, so there is nothing to refuse.
  test.skipIf(process.getuid?.() === 0)("a file that cannot be written is left alone, with no copy kept", async () => {
    const path = freshMp3();
    const before = Buffer.from(await Bun.file(path).arrayBuffer());
    chmodSync(path, 0o444);
    expect((await writeTags(path, { title: "Refused" })).status).toBe(500);
    expect(Buffer.from(await Bun.file(path).arrayBuffer()).equals(before)).toBe(true);
    expect(leftovers()).toEqual([]);
  });

  test("a set-ID bit survives the in-place write", async () => {
    const path = freshMp3();
    chmodSync(path, 0o4640);
    expect((await writeTags(path, { title: "Bits" })).status).toBe(200);
    expect(statSync(path).mode & 0o7777).toBe(0o4640);
    expect((await call("PUT", "audio-art", { form: artForm(path, PNG, "image/png") })).status).toBe(200);
    expect(statSync(path).mode & 0o7777).toBe(0o4640);
  });

  test("a copy that cannot be removed after the write does not turn it into a failure", async () => {
    const path = freshMp3();
    const real = fs.rmSync;
    const rm = spyOn(fs, "rmSync").mockImplementation(((target: string, options?: fs.RmOptions) => {
      if (String(target).endsWith(".id3tmp")) throw new Error("EBUSY");
      return real(target, options);
    }) as typeof fs.rmSync);
    try {
      expect((await writeTags(path, { title: "Landed" })).status).toBe(200);
    } finally {
      rm.mockRestore();
    }
    expect((await readTags(path)).body?.title).toBe("Landed");
    for (const name of leftovers()) rmSync(join(root, name));
  });

  test("a damaged file that cannot be put back keeps the finished copy, named in the error", async () => {
    const path = freshMp3();
    const real = fs.writeFileSync;
    let writes = 0;
    const write = spyOn(fs, "writeFileSync").mockImplementation(((target: string, data: Buffer, options?: fs.WriteFileOptions) => {
      if (target !== path) return real(target, data, options);
      writes++;
      if (writes === 1) real(target, data.subarray(0, 100)); // cut short, then fail
      throw new Error("EIO");
    }) as typeof fs.writeFileSync);
    let response: Awaited<ReturnType<typeof writeTags>>;
    try {
      response = await writeTags(path, { title: "Only in the copy" });
    } finally {
      write.mockRestore();
    }
    expect(response.status).toBe(500);
    const [kept] = leftovers();
    expect(kept).toBeDefined();
    expect(String(response.body?.error)).toContain(kept as string);
    expect(NodeID3.read(join(root, kept as string)).title).toBe("Only in the copy");
    for (const name of leftovers()) rmSync(join(root, name));
  });

  test("it is the same file afterwards: a second name for it shows the new tags too", async () => {
    const path = freshMp3();
    const second = `${path}.link.mp3`;
    linkSync(path, second);
    const inode = statSync(path).ino;
    expect((await writeTags(path, { title: "Shared" })).status).toBe(200);
    expect(statSync(path).ino).toBe(inode);
    expect(statSync(second).ino).toBe(inode);
    expect((await readTags(second)).body?.title).toBe("Shared");
    expect((await call("PUT", "audio-art", { form: artForm(path, PNG, "image/png") })).status).toBe(200);
    expect((await readTags(second)).body?.art).toMatchObject({ mime: "image/png" });
  });
});
