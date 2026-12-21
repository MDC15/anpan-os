import { test, expect, describe } from "bun:test";
import { decodeM3u, parseM3u } from "../src/lib/m3u";

describe("parseM3u", () => {
  test("relative, absolute, Windows-relative and file: entries; other schemes and drives dropped", () => {
    const text = [
      "#EXTM3U",
      "#EXTINF:-1,Title A",
      "a.mp3",
      "sub\\b.flac",
      "/abs/c.ogg",
      "file:///abs/d%20e.mp3",
      "#EXTINF:10,Dropped with its entry",
      "https://example.com/x.mp3",
      "C:\\Music\\f.mp3",
      "../up.mp3",
      "  ",
    ].join("\r\n");
    expect(parseM3u(text, "/music/lists/p.m3u")).toEqual([
      { path: "/music/lists/a.mp3", title: "Title A" },
      { path: "/music/lists/sub/b.flac", title: null },
      { path: "/abs/c.ogg", title: null },
      { path: "/abs/d e.mp3", title: null },
      { path: "/music/up.mp3", title: null },
    ]);
  });

  test("a file: URI for another host or a Windows drive names no file here", () => {
    const text = [
      "file://nas/share/a.mp3",
      "file:///C:/Music/b.mp3",
      "file:///d:/c.mp3",
      "file://localhost/abs/d.mp3",
      "file:///abs/e.mp3",
    ].join("\n");
    expect(parseM3u(text, "/p.m3u").map(e => e.path)).toEqual(["/abs/d.mp3", "/abs/e.mp3"]);
  });

  test("a network share or a drive-relative path names no file here; a plain relative one does", () => {
    const text = ["\\\\nas\\share\\a.mp3", "C:Music\\b.mp3", "Album\\c.mp3"].join("\n");
    expect(parseM3u(text, "/p/p.m3u").map(e => e.path)).toEqual(["/p/Album/c.mp3"]);
  });

  test("a title is not carried past the entry it precedes", () => {
    expect(parseM3u("#EXTINF:1,T\n#EXTGRP:x\none.mp3\ntwo.mp3", "/p.m3u")).toEqual([
      { path: "/one.mp3", title: "T" },
      { path: "/two.mp3", title: null },
    ]);
  });
});

describe("decodeM3u", () => {
  test("UTF-8 with a BOM, and Windows-1252 when the bytes are not UTF-8", () => {
    expect(decodeM3u(new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("ベリー.mp3")]))).toBe("ベリー.mp3");
    expect(decodeM3u(new Uint8Array([0x43, 0x61, 0x66, 0xe9, 0x2e, 0x6d, 0x70, 0x33]))).toBe("Café.mp3");
  });
});
