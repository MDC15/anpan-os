import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { TEST_JWT, loginAs } from "./helpers";

/**
 * The audio panel's tags, read through music-metadata. Version 13 renamed several fields
 * (genre → genres, track → trackNumber/trackTotal, albumartist → albumArtist), and nothing
 * failed: the route kept answering, with those tags quietly null. This pins every tag the
 * panel shows, from a real ID3v2.3 file made by ffmpeg (tests/fixtures/tagged.mp3).
 */

const app = createApp(TEST_JWT);
let cookie: string;
let root: string;

beforeAll(async () => {
  cookie = await loginAs();
  root = mkdtempSync(join(tmpdir(), "anpan-audio-"));
  copyFileSync(join(import.meta.dir, "fixtures", "tagged.mp3"), join(root, "tagged.mp3"));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

test("GET /api/files/audio-meta reads every tag the panel shows", async () => {
  const path = encodeURIComponent(join(root, "tagged.mp3"));
  const res = await app.handle(new Request(`http://localhost/api/files/audio-meta?path=${path}`, { headers: { cookie } }));
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    title: "Fixture Song",
    artist: "Anpan Band",
    album: "Test Album",
    albumArtist: "Various",
    genre: "Lo-fi",
    year: 2026,
    track: 3,
    trackOf: 12,
    codec: "MPEG 2.5 Layer 3",
    sampleRate: 8000,
    channels: 1,
    hasArt: false,
  });
});

test("a file that is not audio is a 422, not a crash", async () => {
  await Bun.write(join(root, "notes.txt"), "not audio");
  const path = encodeURIComponent(join(root, "notes.txt"));
  const res = await app.handle(new Request(`http://localhost/api/files/audio-meta?path=${path}`, { headers: { cookie } }));
  expect(res.status).toBe(422);
});
