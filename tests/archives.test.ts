import { test, expect, describe, beforeEach, afterEach, spyOn } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, chmodSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  DEFAULT_ARCHIVE_LIMITS, archiveKind, archiveStem, compressToZip, extractArchive, listTar, listZip,
  diskSpace, openFiles, workspaceOptions, openWithin, parseOpenFilesLimit, publishDir, publishFile, reserveUniquePath, sanitizeExtracted, spareDescriptors, unsafeEntryName, type ArchiveLimits,
} from "../src/lib/archives";
import { JobError } from "../src/lib/jobs";
import { makeTar, makeZip, paxRecord, unicodePathExtra } from "./archive-fixtures";

/**
 * Compress and extract, below the routes. The server runs as root, so every archive is
 * hostile until checked: these build the hostile ones by hand and check that nothing lands
 * outside the folder, that the limits refuse before anything is written, and that nothing
 * existing is ever replaced.
 */

let root: string;
/** Where archives are extracted to; `root` itself stands for the rest of the disk. */
let dest: string;
const lines: string[] = [];
const ctx = { step: (s: string) => { lines.push(s); }, log: (s: string) => { lines.push(s); }, throwIfCancelled: () => {}, commit: () => {} };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "anpan-archives-"));
  dest = join(root, "dest");
  mkdirSync(dest);
  lines.length = 0;
  // The same route on every system: /proc where there is one, else the name in `dest`. The
  // service's private folder is tried only by the tests that name one.
  workspaceOptions.viaProc = true;
  workspaceOptions.privateDir = () => null;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Write `bytes` as `name` in the extraction folder and return its path. */
async function put(name: string, bytes: Uint8Array): Promise<string> {
  const path = join(dest, name);
  await Bun.write(path, bytes);
  return path;
}

/** Everything in `dir` other than the archives the test put there, recursively, as relative paths. */
function tree(dir: string, prefix = ""): string[] {
  return readdirSync(dir).sort().flatMap(name => {
    const rel = prefix + name;
    if (!prefix && archiveKind(name)) return [];
    const info = lstatSync(join(dir, name));
    return info.isDirectory() ? [rel + "/", ...tree(join(dir, name), rel + "/")] : [rel];
  });
}

const limits = (patch: Partial<ArchiveLimits>): ArchiveLimits => ({ ...DEFAULT_ARCHIVE_LIMITS, ...patch });

describe("names", () => {
  test("entry names that leave the folder are refused, harmless ones pass", () => {
    for (const bad of ["../x", "a/../../x", "/etc/passwd", "..\\x", "a\\..\\..\\x", "\\x", "C:\\x", "c:x", "a\0b", ""]) {
      expect(unsafeEntryName(bad)).not.toBeNull();
    }
    for (const ok of ["a.txt", "dir/", "./dir/file", "a..b", "..a/b", "über/ファイル.txt"]) {
      expect(unsafeEntryName(ok)).toBeNull();
    }
  });

  test("archive kinds and stems", () => {
    expect(archiveKind("A.ZIP")).toBe("zip");
    expect(archiveKind("a.tar.gz")).toBe("tar.gz");
    expect(archiveKind("a.tgz")).toBe("tar.gz");
    expect(archiveKind("a.tar")).toBe("tar");
    expect(archiveKind("a.rar")).toBeNull();
    expect(archiveKind("a.gz")).toBeNull();
    expect(archiveStem("photos.tar.gz")).toBe("photos");
    expect(archiveStem("photos.zip")).toBe("photos");
    expect(archiveStem(".zip")).toBe(".zip");
  });

  test("a taken name gets a number, and nothing is replaced", async () => {
    await Bun.write(join(dest, "a.zip"), "keep");
    mkdirSync(join(dest, "a (2).zip"));
    symlinkSync("/nonexistent", join(dest, "a (3).zip"));
    const create = async (p: string) => { await (await open(p, "wx")).close(); };
    expect(await reserveUniquePath(dest, "a.zip", create, ".zip")).toBe(join(dest, "a (4).zip"));
    expect((await Bun.file(join(dest, "a.zip")).text())).toBe("keep");
  });
});

describe("reading the index", () => {
  test("a zip's entries, types and sizes", async () => {
    const path = await put("x.zip", makeZip([
      { name: "dir/" }, { name: "dir/a.txt", data: "hello" }, { name: "link", symlinkTo: "dir/a.txt" },
    ]));
    expect(await listZip(Bun.file(path), "x.zip", DEFAULT_ARCHIVE_LIMITS)).toEqual([
      { name: "dir/", size: 0, type: "dir", encrypted: false, aliases: [] },
      { name: "dir/a.txt", size: 5, type: "file", encrypted: false, aliases: [] },
      { name: "link", size: 0, type: "symlink", encrypted: false, aliases: [] },
    ]);
  });

  test("a zip Bun wrote reads the same", async () => {
    const path = join(dest, "bun.zip");
    await Bun.Archive.write(path, { "a.txt": "abc", "d/b.txt": "defg" });
    const entries = await listZip(Bun.file(path), "x.zip", DEFAULT_ARCHIVE_LIMITS);
    expect(entries.map(e => [e.name, e.size])).toEqual([["a.txt", 3], ["d/b.txt", 4]]);
  });

  test("a tar's and a tar.gz's entries", async () => {
    const tar = makeTar([{ name: "d", type: "5" }, { name: "d/a.txt", data: "x".repeat(700) }, { name: "l", type: "2", linkname: "d/a.txt" }]);
    const plain = await put("x.tar", tar);
    const gz = await put("x.tar.gz", Bun.gzipSync(tar));
    for (const [path, isGz] of [[plain, false], [gz, true]] as const) {
      const entries = await listTar(Bun.file(path), "x.tar", isGz, DEFAULT_ARCHIVE_LIMITS);
      expect(entries.map(e => [e.name, e.type, e.size])).toEqual([["d", "dir", 0], ["d/a.txt", "file", 700], ["l", "symlink", 0]]);
    }
  });

  test("PAX records are measured in bytes, so a multibyte path does not swallow the next record", async () => {
    const pax = paxRecord("path", "über/ファイル.txt") + paxRecord("size", "5");
    const path = await put("pax.tar", makeTar([{ name: "pax", type: "x", data: pax }, { name: "short-name", data: "hello" }]));
    const entries = await listTar(Bun.file(path), "pax.tar", false, DEFAULT_ARCHIVE_LIMITS);
    expect(entries.map(e => [e.name, e.size])).toEqual([["über/ファイル.txt", 5]]);
  });

  test("damaged tar headers are refused, never read as numbers they are not", async () => {
    const cases: Array<[string, Uint8Array]> = [
      ["size-text.tar", makeTar([{ name: "a", data: "x", rawSize: "12abc" }])],
      ["pax-overrun.tar", makeTar([{ name: "pax", type: "x", data: "99 path=a\n" }, { name: "a", data: "x" }])],
      ["pax-negative.tar", makeTar([{ name: "pax", type: "x", data: paxRecord("size", "-5") }, { name: "a", data: "x" }])],
      ["pax-float.tar", makeTar([{ name: "pax", type: "x", data: paxRecord("size", "1e3") }, { name: "a", data: "x" }])],
    ];
    for (const [name, bytes] of cases) {
      const path = await put(name, bytes);
      await expect(listTar(Bun.file(path), name, false, DEFAULT_ARCHIVE_LIMITS)).rejects.toThrow("not a tar archive");
    }
  });

  test("a tar cut short inside an entry or a header is refused; one cut between entries is not", async () => {
    const tar = makeTar([{ name: "a", data: "x".repeat(1000) }, { name: "b", data: "y" }]);
    for (const [name, end] of [["mid-data.tar", 512 + 512], ["mid-header.tar", 512 + 1024 + 100]] as const) {
      const path = await put(name, tar.subarray(0, end));
      await expect(listTar(Bun.file(path), name, false, DEFAULT_ARCHIVE_LIMITS)).rejects.toThrow("cut short");
    }
    const whole = await put("no-end-blocks.tar", tar.subarray(0, 512 + 1024));
    expect((await listTar(Bun.file(whole), "x.tar", false, DEFAULT_ARCHIVE_LIMITS)).map(e => e.name)).toEqual(["a"]);
  });

  test("metadata alone cannot keep the scan busy: header bytes have a budget", async () => {
    // 65 PAX headers of almost 1 MB each, every one a well-formed record the parser reads,
    // and one file: under every per-file limit, but more header data than any archive within
    // them needs. Gzipped, this is a few hundred KB.
    const record = paxRecord("comment", "c".repeat(1024 ** 2 - 64));
    const one = { name: "pax", type: "x" as const, data: record };
    // One of them alone is fine: the refusal below is the budget, not a malformed record.
    const single = await put("one.tar", makeTar([one, { name: "a", data: "x" }]));
    expect((await listTar(Bun.file(single), "one.tar", false, limits({ maxEntries: 10, maxBytes: 1024 }))).map(e => e.name)).toEqual(["a"]);
    const path = await put("meta.tar.gz", Bun.gzipSync(makeTar([...Array.from({ length: 65 }, () => one), { name: "a", data: "x" }])));
    await expect(listTar(Bun.file(path), "meta.tar.gz", true, limits({ maxEntries: 10, maxBytes: 1024 })))
      .rejects.toThrow("more header data");
  });

  test("the scan stops when the job is cancelled", async () => {
    const path = await put("c.tar", makeTar([{ name: "a", data: "x" }]));
    const cancelled = () => { throw new JobError("Cancelled"); };
    await expect(listTar(Bun.file(path), "c.tar", false, DEFAULT_ARCHIVE_LIMITS, cancelled)).rejects.toThrow("Cancelled");
  });

  test("a zip extra field running past its area is damage, not a RangeError", async () => {
    // A ZIP64 field that claims 100 bytes in an extra area of 12.
    const extra = new Uint8Array([0x01, 0x00, 100, 0x00, 0, 0, 0, 0, 0, 0, 0, 0]);
    const path = await put("extra.zip", makeZip([{ name: "a", data: "x", extra }]));
    await expect(listZip(Bun.file(path), "extra.zip", DEFAULT_ARCHIVE_LIMITS)).rejects.toThrow("not a zip archive");
  });

  test("a file that is not an archive is refused by name", async () => {
    const path = await put("fake.zip", new TextEncoder().encode("just text, no archive here"));
    await expect(listZip(Bun.file(path), "x.zip", DEFAULT_ARCHIVE_LIMITS)).rejects.toThrow("not a zip archive");
    const tar = await put("fake.tar", new Uint8Array(2048).fill(65));
    await expect(listTar(Bun.file(tar), "fake.tar", false, DEFAULT_ARCHIVE_LIMITS)).rejects.toThrow("not a tar archive");
  });
});

describe("extract refuses before writing anything", () => {
  /** Expect extraction to fail with `message`, leaving the folder and the disk untouched. */
  async function refused(name: string, bytes: Uint8Array, message: string, lim = DEFAULT_ARCHIVE_LIMITS) {
    const path = await put(name, bytes);
    await expect(extractArchive(ctx, path, dest, lim)).rejects.toThrow(message);
    expect(tree(dest)).toEqual([]);                       // no result, no staging folder
    expect(readdirSync(root).sort()).toEqual(["dest"]);   // nothing beside it either
  }

  test("zip-slip: ../, absolute, backslash and drive names", async () => {
    await refused("a.zip", makeZip([{ name: "ok.txt", data: "ok" }, { name: "../evil.txt", data: "x" }]), "leads out of the folder");
    await refused("b.zip", makeZip([{ name: join(root, "evil.txt"), data: "x" }]), "absolute path");
    await refused("c.zip", makeZip([{ name: "..\\evil.txt", data: "x" }]), "leads out of the folder");
    await refused("d.zip", makeZip([{ name: "C:\\evil.txt", data: "x" }]), "names a drive");
    await refused("e.tar", makeTar([{ name: "../evil.txt", data: "x" }]), "leads out of the folder");
    await refused("f.tar.gz", Bun.gzipSync(makeTar([{ name: "/tmp/evil.txt", data: "x" }])), "absolute path");
  });

  test("a Unicode path field that leads out is caught, though the plain name is harmless", async () => {
    await refused("u.zip", makeZip([{ name: "benign.txt", data: "x", extra: unicodePathExtra("benign.txt", "../evil.txt") }]), "leads out of the folder");
  });

  test("password-protected and sparse entries", async () => {
    await refused("p.zip", makeZip([{ name: "secret.txt", data: "x", flags: 1 }]), "password-protected");
    await refused("s.tar", makeTar([{ name: "sparse", type: "S", data: "x", size: 1 }]), "sparse files");
  });

  test("too many entries", async () => {
    const entries = Array.from({ length: 5 }, (_, i) => ({ name: `f${i}.txt`, data: "x" }));
    await refused("many.zip", makeZip(entries), "more than the limit of 4", limits({ maxEntries: 4 }));
    await refused("many.tar", makeTar(entries), "more than the limit of 4", limits({ maxEntries: 4 }));
  });

  test("too many bytes: a zip by its index, a gzip bomb as it is read", async () => {
    await refused("big.zip", makeZip([{ name: "a", data: "x".repeat(2000) }]), "more than the limit", limits({ maxBytes: 1000 }));
    // 64 MB of zeros gzips to about 64 KB. The scan stops once the sum passes the limit.
    const bomb = Bun.gzipSync(makeTar([{ name: "zeros", data: new Uint8Array(64 * 1024 ** 2) }]));
    expect(bomb.length).toBeLessThan(1024 ** 2);
    await refused("bomb.tar.gz", bomb, "more than the limit", limits({ maxBytes: 1024 ** 2 }));
  });

  test("a tarball larger than the in-memory limit", async () => {
    await refused("big.tar", makeTar([{ name: "a", data: "x".repeat(5000) }]), "read into memory", limits({ maxTarFileBytes: 4096 }));
  });

  test("more than the free space", async () => {
    // The disk reports just under what the archive claims plus the 64 MB kept free; the size
    // limit is well above the claim, so free space is what refuses it.
    const claim = 100 * 1024 ** 2;
    const zip = makeZip([{ name: "big", data: "x", declaredSize: claim }]);
    const free = spyOn(diskSpace, "free").mockResolvedValue(claim + 64 * 1024 ** 2 - 1);
    try {
      await refused("huge.zip", zip, "Not enough free space", limits({ maxBytes: 10 * claim }));
    } finally {
      free.mockRestore();
    }
  });
});

describe("extract", () => {
  test("into a new folder named after the archive, then a numbered one, never replacing", async () => {
    const path = await put("photos.zip", makeZip([{ name: "a.txt", data: "1" }, { name: "b.txt", data: "2" }]));
    await Bun.write(join(dest, "photos (2)"), "a file in the way");
    expect(await extractArchive(ctx, path, dest)).toBe(join(dest, "photos"));
    expect(await extractArchive(ctx, path, dest)).toBe(join(dest, "photos (3)"));
    expect((await Bun.file(join(dest, "photos", "b.txt")).text())).toBe("2");
    expect((await Bun.file(join(dest, "photos (2)")).text())).toBe("a file in the way");
    expect(tree(dest)).toEqual(["photos/", "photos/a.txt", "photos/b.txt", "photos (2)", "photos (3)/", "photos (3)/a.txt", "photos (3)/b.txt"]);
  });

  test("the folder is shut to others while it is filled, and published with a new folder's mode", async () => {
    const path = await put("shut.zip", makeZip([{ name: "a.txt", data: "1" }, { name: "b.txt", data: "2" }]));
    let modeWhileFilled = -1;
    const watching = {
      ...ctx,
      step: (s: string) => {
        lines.push(s);
        if (s === "Checking the extracted files") {
          const staging = readdirSync(dest).find(n => n.startsWith(".anpan-extract-"))!;
          modeWhileFilled = statSync(join(dest, staging)).mode & 0o777;
        }
      },
    };
    const out = await extractArchive(watching, path, dest);
    expect(modeWhileFilled).toBe(0o700);
    expect(statSync(out).mode & 0o777).toBe(0o777 & ~process.umask());
  });

  test("an archive holding one folder gives that folder, not folder/folder", async () => {
    const path = await put("release-1.2.tar.gz", Bun.gzipSync(makeTar([{ name: "app", type: "5" }, { name: "app/run.sh", data: "#!/bin/sh\n", mode: 0o755 }])));
    expect(await extractArchive(ctx, path, dest)).toBe(join(dest, "app"));
    expect(statSync(join(dest, "app", "run.sh")).mode & 0o777).toBe(0o755);
  });

  test("links that stay inside are kept; ones that leave, and their chains, are not", async () => {
    await Bun.write(join(root, "secret"), "outside");
    const path = await put("links.zip", makeZip([
      { name: "a.txt", data: "inside" },
      { name: "good", symlinkTo: "a.txt" },
      { name: "abs", symlinkTo: join(root, "secret") },
      { name: "up", symlinkTo: "../secret" },
      { name: "self", symlinkTo: "." },
      { name: "chain", symlinkTo: "self/../secret" },
    ]));
    const out = await extractArchive(ctx, path, dest);
    expect(readdirSync(out).sort()).toEqual(["a.txt", "good", "self"]);
    expect(readlinkSync(join(out, "good"))).toBe("a.txt");
  });

  test("in an archive holding one folder, a link to that folder's parent is dropped", async () => {
    const path = await put("app.tar", makeTar([
      { name: "app", type: "5" }, { name: "app/f", data: "f" },
      { name: "app/up", type: "2", linkname: ".." }, { name: "app/self", type: "2", linkname: "." },
    ]));
    const out = await extractArchive(ctx, path, dest);
    expect(out).toBe(join(dest, "app"));
    expect(readdirSync(out).sort()).toEqual(["f", "self"]);
    // Bun keeps it (it stays inside what Bun extracted to); the check after removes it.
    expect(lines).toContain("Removed 1 link or special file leading outside the folder");
  });

  for (const kind of ["zip", "tar"] as const) {
    test(`in a ${kind} holding one folder, a link that climbs out of it and back in by name is dropped`, async () => {
      // Inside the staging folder `photos/a -> ../photos/b.txt` reaches photos/b.txt, but the
      // folder is published as "photos (2)", where the same text reaches the existing photos.
      mkdirSync(join(dest, "photos"));
      writeFileSync(join(dest, "photos", "b.txt"), "someone else's");
      const links = [
        { name: "photos/a", to: "../photos/b.txt" },
        { name: "photos/self", to: "." },
        { name: "photos/sub/ok", to: "../b.txt" },
      ];
      const bytes = kind === "zip"
        ? makeZip([
          { name: "photos/" }, { name: "photos/sub/" }, { name: "photos/b.txt", data: "from the archive" },
          ...links.map(l => ({ name: l.name, symlinkTo: l.to })),
        ])
        : makeTar([
          { name: "photos", type: "5" }, { name: "photos/sub", type: "5" }, { name: "photos/b.txt", data: "from the archive" },
          ...links.map(l => ({ name: l.name, type: "2" as const, linkname: l.to })),
        ]);
      const out = await extractArchive(ctx, await put(`photos.${kind}`, bytes), dest);
      expect(out).toBe(join(dest, "photos (2)"));
      expect(tree(out)).toEqual(["b.txt", "self", "sub/", "sub/ok"]);
      expect(readFileSync(join(out, "sub", "ok"), "utf8")).toBe("from the archive");
      // Compared exactly and canonically: on macOS the temp folder sits under a symlink
      // (/var -> /private/var), which realpath resolves and `out` does not.
      const realOut = realpathSync(out);
      expect(realpathSync(join(out, "self"))).toBe(realOut);
      expect(realpathSync(join(out, "sub", "ok"))).toBe(join(realOut, "b.txt"));
      expect(lines).toContain("Removed 1 link or special file leading outside the folder");
    });
  }

  test("a zip with a tarball in front is extracted as the zip whose index was checked", async () => {
    const tar = makeTar([{ name: "from-tar.txt", data: "tar" }]);
    const zip = makeZip([{ name: "from-zip.txt", data: "zip" }]);
    const path = await put("prefixed.zip", new Uint8Array([...tar, ...zip]));
    const out = await extractArchive(ctx, path, dest);
    expect(readdirSync(out)).toEqual(["from-zip.txt"]);
  });

  test("hard links and devices in a tar are not created", async () => {
    await Bun.write(join(root, "victim"), "outside");
    const path = await put("odd.tar", makeTar([
      { name: "hl", type: "1", linkname: join(root, "victim") },
      { name: "fifo", type: "6" },
      { name: "ok.txt", data: "ok" },
    ]));
    const out = await extractArchive(ctx, path, dest);
    expect(readdirSync(out)).toEqual(["ok.txt"]);
    expect(lines.some(l => l.includes("2 hard links or special files"))).toBe(true);
  });
});

describe("extract against a changing disk", () => {
  test("the archive is read from the file opened at the start, even if another is renamed over it", async () => {
    const path = await put("a.zip", makeZip([{ name: "original.txt", data: "checked" }]));
    const other = join(root, "other.zip");
    await Bun.write(other, makeZip([{ name: "swapped.txt", data: "x".repeat(5000) }]));
    const swapping = { ...ctx, step: (s: string) => { lines.push(s); if (s === "Reading the archive's index") renameSync(other, path); } };
    const out = await extractArchive(swapping, path, dest);
    expect(readdirSync(out)).toEqual(["original.txt"]);
  });

  test("an archive that is a link out of the root when the job opens it is refused", async () => {
    const outside = join(root, "outside.zip");
    await Bun.write(outside, makeZip([{ name: "x", data: "x" }]));
    symlinkSync(outside, join(dest, "link.zip"));
    await expect(extractArchive(ctx, join(dest, "link.zip"), dest, DEFAULT_ARCHIVE_LIMITS, dest)).rejects.toThrow("no longer inside");
  });

  test("a cancel while the files are checked leaves nothing behind", async () => {
    let cancelled = false;
    const cancelling = {
      step: (s: string) => { if (s === "Checking the extracted files") cancelled = true; },
      log: () => {},
      throwIfCancelled: () => { if (cancelled) throw new JobError("Cancelled"); },
      commit: () => { if (cancelled) throw new JobError("Cancelled"); },
    };
    const path = await put("c.zip", makeZip([{ name: "a.txt", data: "a" }]));
    await expect(extractArchive(cancelling, path, dest)).rejects.toThrow("Cancelled");
    expect(readdirSync(dest)).toEqual(["c.zip"]);
  });

  test("a cancel after the staging folder was replaced leaves the replacement alone", async () => {
    let staging = "";
    const swapping = {
      ...ctx,
      // The first check for a cancel once the staging folder exists: it is renamed away and a
      // folder of someone else's takes its name, then the job is cancelled.
      throwIfCancelled: () => {
        const name = readdirSync(dest).find(n => n.startsWith(".anpan-extract-"));
        if (!name || staging) return;
        staging = join(dest, name);
        renameSync(staging, join(root, "moved-away"));
        mkdirSync(staging);
        writeFileSync(join(staging, "keep.txt"), "someone else's");
        throw new JobError("Cancelled");
      },
    };
    const path = await put("c.zip", makeZip([{ name: "a.txt", data: "a" }]));
    await expect(extractArchive(swapping, path, dest)).rejects.toThrow("Cancelled");
    expect(readFileSync(join(staging, "keep.txt"), "utf8")).toBe("someone else's");
    expect(lines.some(l => l.startsWith(`Left ${basename(staging)} in place`))).toBe(true);
  });
});

describe("the staging name taken over by someone else", () => {
  /**
   * A reporter that, once the result is in place, moves the staging folder away and puts a
   * folder of someone else's at its name, as a writer in the same folder could.
   */
  function reoccupying(): { reporter: typeof ctx; occupied: () => string } {
    let staging = "";
    return {
      reporter: {
        ...ctx,
        step: (s: string) => {
          lines.push(s);
          if (s === "Moving into place") staging = join(dest, readdirSync(dest).find(n => n.startsWith(".anpan-extract-"))!);
        },
        log: (s: string) => {
          lines.push(s);
          if (s.startsWith("Extracted ")) {
            renameSync(staging, `${staging}-moved`);
            mkdirSync(staging);
            writeFileSync(join(staging, "keep.txt"), "someone else's");
          }
        },
      },
      occupied: () => staging,
    };
  }

  test("an archive extracted as the staging folder itself leaves the name's new owner alone", async () => {
    const path = await put("many.zip", makeZip([{ name: "a.txt", data: "a" }, { name: "b.txt", data: "b" }]));
    const { reporter, occupied } = reoccupying();
    expect(await extractArchive(reporter, path, dest)).toBe(join(dest, "many"));
    expect(readFileSync(join(occupied(), "keep.txt"), "utf8")).toBe("someone else's");
  });

  test("an archive holding one folder, its emptied staging folder removed, leaves the name's new owner alone", async () => {
    const path = await put("one.tar", makeTar([{ name: "app", type: "5" }, { name: "app/f", data: "f" }]));
    const { reporter, occupied } = reoccupying();
    expect(await extractArchive(reporter, path, dest)).toBe(join(dest, "app"));
    expect(readFileSync(join(occupied(), "keep.txt"), "utf8")).toBe("someone else's");
  });

  test("swapped while it is checked, then cancelled: the work is cleared where it really is, the newcomer untouched", async () => {
    if (process.platform !== "linux") return;   // the held folder is reached through /proc
    const path = await put("many.zip", makeZip([{ name: "a.txt", data: "a" }, { name: "b.txt", data: "b" }]));
    let staging = "";
    const reporter = {
      ...ctx,
      step: (s: string) => {
        lines.push(s);
        if (s === "Checking the extracted files") {
          staging = join(dest, readdirSync(dest).find(n => n.startsWith(".anpan-extract-"))!);
          renameSync(staging, `${staging}-moved`);
          mkdirSync(join(staging, "out"), { recursive: true });
          writeFileSync(join(staging, "out", "keep.txt"), "someone else's");
        }
      },
      commit: () => { throw new JobError("Cancelled"); },
    };
    await expect(extractArchive(reporter, path, dest)).rejects.toThrow("Cancelled");
    expect(readFileSync(join(staging, "out", "keep.txt"), "utf8")).toBe("someone else's");
    expect(existsSync(join(dest, "many"))).toBe(false);
    // The moved folder is reached through its open handle, and what was extracted is cleared.
    expect(readdirSync(`${staging}-moved`)).toEqual([]);
  });

  /** A reporter that, at `step`, moves the staging folder away and puts another at its name. */
  function swapsAt(step: string, inside: Record<string, string>): { reporter: typeof ctx; swapped: () => string } {
    let staging = "";
    return {
      reporter: {
        ...ctx,
        step: (s: string) => {
          lines.push(s);
          if (s !== step) return;
          staging = join(dest, readdirSync(dest).find(n => n.startsWith(".anpan-extract-"))!);
          renameSync(staging, `${staging}-moved`);
          for (const [rel, data] of Object.entries(inside)) {
            mkdirSync(join(staging, rel, ".."), { recursive: true });
            if (!rel.endsWith("/")) writeFileSync(join(staging, rel), data);
          }
          mkdirSync(staging, { recursive: true });
        },
      },
      swapped: () => staging,
    };
  }

  for (const step of ["Checking the extracted files", "Moving into place"]) {
    test(`reached by name, swapped at "${step}": refused, nothing published, the newcomer untouched`, async () => {
      workspaceOptions.viaProc = false;
      const path = await put("many.zip", makeZip([{ name: "a.txt", data: "a" }, { name: "b.txt", data: "b" }]));
      const { reporter, swapped } = swapsAt(step, { "out/keep.txt": "someone else's" });
      await expect(extractArchive(reporter, path, dest)).rejects.toThrow("was replaced by something else");
      expect(existsSync(join(dest, "many"))).toBe(false);
      expect(readdirSync(join(swapped(), "out"))).toEqual(["keep.txt"]);
    });
  }

  test("reached by name, swapped after publishing: an empty folder in the newcomer is not removed", async () => {
    workspaceOptions.viaProc = false;
    const path = await put("one.tar", makeTar([{ name: "app", type: "5" }, { name: "app/f", data: "f" }]));
    let staging = "";
    const reporter = {
      ...ctx,
      log: (s: string) => {
        lines.push(s);
        if (!s.startsWith("Extracted ")) return;
        staging = join(dest, readdirSync(dest).find(n => n.startsWith(".anpan-extract-"))!);
        renameSync(staging, `${staging}-moved`);
        mkdirSync(join(staging, "out"), { recursive: true });
      },
    };
    expect(await extractArchive(reporter, path, dest)).toBe(join(dest, "app"));
    expect(existsSync(join(staging, "out"))).toBe(true);
  });

  test("in the service's private folder, nothing is staged where others can write", async () => {
    workspaceOptions.viaProc = false;
    const own = join(root, "private");
    workspaceOptions.privateDir = () => own;
    const path = await put("many.zip", makeZip([{ name: "a.txt", data: "a" }, { name: "b.txt", data: "b" }]));
    const seen: string[][] = [];
    const reporter = { ...ctx, step: (s: string) => { lines.push(s); if (s === "Checking the extracted files") seen.push(readdirSync(dest), readdirSync(own)); } };
    expect(await extractArchive(reporter, path, dest)).toBe(join(dest, "many"));
    expect(seen[0]).toEqual(["many.zip"]);
    expect(seen[1]!.length).toBe(1);
    expect(statSync(own).mode & 0o777).toBe(0o700);
    expect(readdirSync(own)).toEqual([]);
    expect(readdirSync(join(dest, "many")).sort()).toEqual(["a.txt", "b.txt"]);
  });

  test("a private folder others can enter is not used", async () => {
    workspaceOptions.viaProc = false;
    const own = join(root, "private");
    mkdirSync(own);
    chmodSync(own, 0o755);
    workspaceOptions.privateDir = () => own;
    const path = await put("many.zip", makeZip([{ name: "a.txt", data: "a" }, { name: "b.txt", data: "b" }]));
    let staged: string[] = [];
    const reporter = { ...ctx, step: (s: string) => { lines.push(s); if (s === "Checking the extracted files") staged = readdirSync(dest); } };
    expect(await extractArchive(reporter, path, dest)).toBe(join(dest, "many"));
    expect(staged.some(n => n.startsWith(".anpan-extract-"))).toBe(true);
    expect(readdirSync(own)).toEqual([]);
  });

  test("swapped while it is checked, then published: the result is what was extracted", async () => {
    if (process.platform !== "linux") return;   // the held folder is reached through /proc
    const path = await put("many.zip", makeZip([{ name: "a.txt", data: "a" }, { name: "b.txt", data: "b" }]));
    let staging = "";
    const reporter = {
      ...ctx,
      step: (s: string) => {
        lines.push(s);
        if (s === "Checking the extracted files") {
          staging = join(dest, readdirSync(dest).find(n => n.startsWith(".anpan-extract-"))!);
          renameSync(staging, `${staging}-moved`);
          mkdirSync(join(staging, "out"), { recursive: true });
          writeFileSync(join(staging, "out", "planted.txt"), "not from the archive");
        }
      },
    };
    expect(await extractArchive(reporter, path, dest)).toBe(join(dest, "many"));
    expect(readdirSync(join(dest, "many")).sort()).toEqual(["a.txt", "b.txt"]);
    expect(readFileSync(join(staging, "out", "planted.txt"), "utf8")).toBe("not from the archive");
  });

  test("an archive holding one folder, its staging folder no longer empty, leaves it in place", async () => {
    const path = await put("one.tar", makeTar([{ name: "app", type: "5" }, { name: "app/f", data: "f" }]));
    let staging = "";
    const reporter = {
      ...ctx,
      // Just before publishing, something else puts a file beside the folder to be moved out,
      // so the staging folder is not empty once it has gone and rmdir fails.
      commit: () => {
        staging = join(dest, readdirSync(dest).find(n => n.startsWith(".anpan-extract-"))!);
        writeFileSync(join(staging, "keep.txt"), "someone else's");
      },
    };
    expect(await extractArchive(reporter, path, dest)).toBe(join(dest, "app"));
    expect(readFileSync(join(staging, "keep.txt"), "utf8")).toBe("someone else's");
    expect(lines.some(l => l.startsWith(`Left ${basename(staging)} in place`))).toBe(true);
  });

  test("a zip published by rename leaves a file put at its staged name since alone", async () => {
    const staged = join(dest, ".staged.zip");
    await Bun.write(staged, "complete zip");
    const out = await publishFile(staged, dest, "a.zip", ".zip", {
      linkFile: async () => { throw Object.assign(new Error("not supported"), { code: "EPERM" }); },
      renameNoReplace: (from, to) => {
        renameSync(from, to);
        writeFileSync(from, "someone else's");
        return "renamed";
      },
    });
    expect(await Bun.file(out).text()).toBe("complete zip");
    expect(readFileSync(staged, "utf8")).toBe("someone else's");
  });

  test("a compressed zip, once handed over, is not removed again by its job", async () => {
    const src = join(root, "photos");
    mkdirSync(src);
    await Bun.write(join(src, "a.jpg"), "jpeg");
    let staged = "";
    const reporter = {
      ...ctx,
      // The commit point comes after the zip is written, so its staged name is there to read.
      commit: () => { staged = join(dest, readdirSync(dest).find(n => n.startsWith(".anpan-zip-"))!); },
      log: (s: string) => { lines.push(s); if (s.startsWith("Wrote ")) writeFileSync(staged, "someone else's"); },
    };
    expect(await compressToZip(reporter, [src], dest)).toBe(join(dest, "photos.zip"));
    expect(readFileSync(staged, "utf8")).toBe("someone else's");
  });
});

describe("publishing a finished zip", () => {
  /** link() as on a filesystem without hard links. */
  const noHardLinks = async () => { throw Object.assign(new Error("not supported"), { code: "EPERM" }); };
  /** The kernel's rename-without-replace, as where it is not available. */
  const noAtomicRename = () => "unsupported" as const;

  async function stage(): Promise<string> {
    await Bun.write(join(dest, "a.zip"), "someone else's");
    const staged = join(dest, ".staged.zip");
    await Bun.write(staged, "complete zip");
    return staged;
  }

  for (const [how, opts] of [
    ["link()", {}],
    ["rename without replace", { linkFile: noHardLinks }],
    ["an O_EXCL copy", { linkFile: noHardLinks, renameNoReplace: noAtomicRename }],
  ] as const) {
    test(`by ${how}: the next free name, never over an existing file`, async () => {
      const out = await publishFile(await stage(), dest, "a.zip", ".zip", opts);
      expect(out).toBe(join(dest, "a (2).zip"));
      expect(await Bun.file(out).text()).toBe("complete zip");
      expect(await Bun.file(join(dest, "a.zip")).text()).toBe("someone else's");
      expect(readdirSync(dest).sort()).toEqual(["a (2).zip", "a.zip"]);
    });
  }

  test("a failed copy takes its own reservation away, and nothing else", async () => {
    await Bun.write(join(dest, "a.zip"), "someone else's");
    await expect(publishFile(join(dest, "missing"), dest, "a.zip", ".zip", { linkFile: noHardLinks, renameNoReplace: noAtomicRename })).rejects.toThrow();
    expect(readdirSync(dest)).toEqual(["a.zip"]);
  });
});

describe("publishing an extracted folder", () => {
  const noAtomicRename = () => "unsupported" as const;

  test("a failed rename takes away its own empty reservation, and nothing else", async () => {
    mkdirSync(join(dest, "photos"));
    await expect(publishDir(join(root, "missing"), dest, "photos", { renameNoReplace: noAtomicRename })).rejects.toThrow();
    expect(readdirSync(dest)).toEqual(["photos"]);
  });

  for (const [how, opts] of [["rename without replace", {}], ["a checked reservation", { renameNoReplace: noAtomicRename }]] as const) {
    test(`by ${how}: an existing folder, even an empty one, keeps its name and its identity`, async () => {
      mkdirSync(join(dest, "photos"));
      const before = statSync(join(dest, "photos")).ino;
      const source = join(root, "staging");
      mkdirSync(source);
      await Bun.write(join(source, "a.jpg"), "jpeg");
      expect(await publishDir(source, dest, "photos", opts)).toBe(join(dest, "photos (2)"));
      expect(statSync(join(dest, "photos")).ino).toBe(before);
      expect(readdirSync(join(dest, "photos"))).toEqual([]);
      expect(readdirSync(join(dest, "photos (2)"))).toEqual(["a.jpg"]);
    });
  }
});

describe("opening a file to read", () => {
  test("refuses a final link, a folder swapped for a link, and anything outside the item", async () => {
    const item = join(root, "item");
    const outside = join(root, "outside");
    mkdirSync(join(item, "sub"), { recursive: true });
    mkdirSync(outside);
    await Bun.write(join(item, "sub", "f"), "inside");
    await Bun.write(join(outside, "f"), "secret");
    symlinkSync(join(outside, "f"), join(item, "link"));

    // The boundary is given canonical, as callers give it; the paths opened are left as they are.
    const top = realpathSync(item);
    const ok = await openWithin(join(item, "sub", "f"), top, true);
    expect(ok).not.toBeNull();
    await ok!.close();
    expect(await openWithin(join(item, "link"), top, true)).toBeNull();
    // The folder the walk listed is now a link out: the same path reaches the secret.
    rmSync(join(item, "sub"), { recursive: true });
    symlinkSync(outside, join(item, "sub"));
    expect(await openWithin(join(item, "sub", "f"), top, true)).toBeNull();
  });

  test("a boundary given once stays put when the item is swapped for a link", async () => {
    const item = join(root, "item");
    const outside = join(root, "outside");
    mkdirSync(item);
    mkdirSync(outside);
    await Bun.write(join(item, "f"), "inside");
    await Bun.write(join(outside, "f"), "secret");
    const top = realpathSync(item);
    // After the walk, the selected folder itself becomes a link to a folder with the same names.
    renameSync(item, join(root, "item-moved"));
    symlinkSync(outside, item);
    expect(await openWithin(join(item, "f"), top, true)).toBeNull();
  });
});

describe("checking an extracted tree", () => {
  test("removes escaping and dangling links and special files, clears setuid", async () => {
    const t = join(root, "t");
    mkdirSync(join(t, "sub"), { recursive: true });
    await Bun.write(join(root, "secret"), "outside");
    await Bun.write(join(t, "file"), "x");
    chmodSync(join(t, "file"), 0o4755);
    symlinkSync("file", join(t, "ok"));
    symlinkSync(join(root, "secret"), join(t, "abs"));
    symlinkSync("../../secret", join(t, "sub", "up"));
    symlinkSync("..", join(t, "sub", "parent"));          // inside: t itself
    symlinkSync("sub/parent/..", join(t, "escape"));      // inside by its text, outside for real
    symlinkSync("missing", join(t, "dangling"));
    Bun.spawnSync(["mkfifo", join(t, "fifo")]);

    const result = await sanitizeExtracted(t);
    expect(tree(t)).toEqual(["file", "ok", "sub/", "sub/parent"]);
    expect(statSync(join(t, "file")).mode & 0o7777).toBe(0o755);
    expect(result).toMatchObject({ files: 1, dirs: 1, links: 2, removed: 5 });
  });

  test("removes a link whose walk leaves the folder and comes back in by its name", async () => {
    // Bun drops these itself when it extracts; checked here as a tree could hold them.
    const t = join(root, "photos");
    mkdirSync(join(t, "sub"), { recursive: true });
    await Bun.write(join(t, "b.txt"), "x");
    symlinkSync(".", join(t, "self"));
    symlinkSync("../photos/b.txt", join(t, "back"));            // out and in by its text
    symlinkSync("self/../photos/b.txt", join(t, "chain"));      // out only through `self`
    symlinkSync("../self/./sub/../b.txt", join(t, "sub", "ok")); // through `self`, never out
    symlinkSync("b.txt/..", join(t, "through-file"));            // a file is not a folder

    const result = await sanitizeExtracted(t);
    expect(tree(t)).toEqual(["b.txt", "self", "sub/", "sub/ok"]);
    expect(result).toMatchObject({ links: 2, removed: 3 });
  });
});

describe("compress", () => {
  test("one folder → <name>.zip with modes, times and empty folders; a second → <name> (2).zip", async () => {
    const src = join(root, "photos");
    mkdirSync(join(src, "empty"), { recursive: true });
    await Bun.write(join(src, "run.sh"), "#!/bin/sh\n");
    chmodSync(join(src, "run.sh"), 0o750);
    utimesSync(join(src, "run.sh"), new Date("2020-01-02T00:00:00Z"), new Date("2020-01-02T00:00:00Z"));

    expect(await compressToZip(ctx, [src], dest)).toBe(join(dest, "photos.zip"));
    expect(await compressToZip(ctx, [src], dest)).toBe(join(dest, "photos (2).zip"));

    const out = join(root, "check");
    await new Bun.Archive(Bun.file(join(dest, "photos.zip"))).extract(out);
    expect(tree(out)).toEqual(["photos/", "photos/empty/", "photos/run.sh"]);
    expect(statSync(join(out, "photos", "run.sh")).mode & 0o777).toBe(0o750);
    expect(statSync(join(out, "photos", "run.sh")).mtime.toISOString()).toBe("2020-01-02T00:00:00.000Z");
  });

  test("several items → Archive.zip, each under its own name", async () => {
    await Bun.write(join(root, "a.txt"), "a");
    mkdirSync(join(root, "d"));
    await Bun.write(join(root, "d", "b.txt"), "b");
    const zip = await compressToZip(ctx, [join(root, "a.txt"), join(root, "d")], dest);
    expect(zip).toBe(join(dest, "Archive.zip"));
    expect((await listZip(Bun.file(zip), "x.zip", DEFAULT_ARCHIVE_LIMITS)).map(e => e.name).sort()).toEqual(["a.txt", "d/", "d/b.txt"]);
  });

  test("symlinks are skipped, never followed out of the selection", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    await Bun.write(join(outside, "secret"), "do not archive");
    const src = join(root, "src");
    mkdirSync(src);
    await Bun.write(join(src, "a.txt"), "a");
    symlinkSync(join(outside, "secret"), join(src, "file-link"));
    symlinkSync(outside, join(src, "dir-link"));

    const zip = await compressToZip(ctx, [src], dest);
    expect((await listZip(Bun.file(zip), "x.zip", DEFAULT_ARCHIVE_LIMITS)).map(e => e.name).sort()).toEqual(["src/", "src/a.txt"]);
    expect(lines).toContain("Skipping 2 symbolic links or special files");
    expect(await compressToZip(ctx, [join(src, "file-link")], dest).catch((e: Error) => e.message)).toContain("Nothing to compress");
  });

  test("a file named __proto__ is kept, not taken for the object's prototype", async () => {
    const src = join(root, "odd");
    mkdirSync(src);
    await Bun.write(join(src, "__proto__"), "p");
    await Bun.write(join(root, "__proto__"), "top");
    const zip = await compressToZip(ctx, [src, join(root, "__proto__")], dest);
    expect((await listZip(Bun.file(zip), "x.zip", DEFAULT_ARCHIVE_LIMITS)).map(e => e.name).sort()).toEqual(["__proto__", "odd/", "odd/__proto__"]);
  });

  test("a name taken while the zip is written gets the next number; the zip only appears complete", async () => {
    const src = join(root, "src");
    mkdirSync(src);
    await Bun.write(join(src, "a"), "a");
    // Synchronous, as step() is: the file must exist before the write begins.
    const racing = { ...ctx, step: (s: string) => { if (s.startsWith("Compressing")) writeFileSync(join(dest, "src.zip"), "someone else's"); } };
    const zip = await compressToZip(racing, [src], dest);
    expect(zip).toBe(join(dest, "src (2).zip"));
    expect(await Bun.file(join(dest, "src.zip")).text()).toBe("someone else's");
    expect(readdirSync(dest).sort()).toEqual(["src (2).zip", "src.zip"]);   // no staging file left
  });

  test("an item no longer inside the root when the job runs is refused", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    await Bun.write(join(outside, "secret"), "secret");
    await expect(compressToZip(ctx, [join(outside, "secret")], dest, DEFAULT_ARCHIVE_LIMITS, dest)).rejects.toThrow("no longer inside");
    expect(readdirSync(dest)).toEqual([]);
  });

  test("too many entries is refused, and no zip is left behind", async () => {
    const src = join(root, "many");
    mkdirSync(src);
    for (let i = 0; i < 5; i++) await Bun.write(join(src, `f${i}`), "x");
    await expect(compressToZip(ctx, [src], dest, limits({ maxEntries: 4 }))).rejects.toThrow("More than the limit of 4");
    expect(readdirSync(dest)).toEqual([]);
  });

  test("more files than the server can hold open is refused before any is opened, and no zip is left", async () => {
    const src = join(root, "many");
    mkdirSync(join(src, "sub"), { recursive: true });
    for (const name of ["a", "b", join("sub", "c")]) await Bun.write(join(src, name), "x");
    // What is open when the budget is asked for: on Linux /proc shows it, and it must be
    // what was open before the job, not one more per file already seen.
    const openNow = () => process.platform === "linux" ? readdirSync("/proc/self/fd").length : 0;
    const before = openNow();
    let atCheck = -1;
    const spare = spyOn(openFiles, "spare").mockImplementation(async () => { atCheck = openNow(); return 2; });
    try {
      await expect(compressToZip(ctx, [src], dest)).rejects.toThrow("Too many files to compress at once (3); this server can open about 2 at a time");
    } finally {
      spare.mockRestore();
    }
    expect(atCheck).toBe(before);
    expect(readdirSync(dest)).toEqual([]);
  });

  test("as many files as the server can spare are compressed as before", async () => {
    const src = join(root, "few");
    mkdirSync(join(src, "sub"), { recursive: true });
    for (const name of ["a", "b", join("sub", "c")]) await Bun.write(join(src, name), name);
    const spare = spyOn(openFiles, "spare").mockResolvedValue(3);
    try {
      const zip = await compressToZip(ctx, [src], dest);
      expect((await listZip(Bun.file(zip), "x.zip", DEFAULT_ARCHIVE_LIMITS)).map(e => e.name).sort())
        .toEqual(["few/", "few/a", "few/b", "few/sub/", "few/sub/c"]);
      expect(readdirSync(dest)).toEqual(["few.zip"]);
    } finally {
      spare.mockRestore();
    }
  });

  test("the open-files limit is read from /proc's text, and a quarter of it is kept back", () => {
    const sample = [
      "Limit                     Soft Limit           Hard Limit           Units     ",
      "Max cpu time              unlimited            unlimited            seconds   ",
      "Max processes             127573               127573               processes ",
      "Max open files            524288               1048576              files     ",
      "Max locked memory         8388608              8388608              bytes     ",
    ].join("\n");
    expect(parseOpenFilesLimit(sample)).toBe(524288);   // the soft limit, not the hard one
    expect(parseOpenFilesLimit(sample.replace("524288 ", "unlimited "))).toBeNull();
    expect(parseOpenFilesLimit("Max processes 10 10 processes\n")).toBeNull();

    expect(spareDescriptors(524288, 40)).toBe(524288 - 40 - 131072);
    expect(spareDescriptors(1024, 24)).toBe(1024 - 24 - 512);       // never less than 512 kept back
    expect(spareDescriptors(1024, 900)).toBe(0);
  });

  test("this machine's real budget can be read", async () => {
    const spare = await openFiles.spare();
    expect(Number.isInteger(spare)).toBe(true);
    // 0 is a real answer: a hard limit of 512 is all reserve.
    expect(spare).toBeGreaterThanOrEqual(0);
  });

  test("two items with one name are refused", async () => {
    mkdirSync(join(root, "x"));
    mkdirSync(join(root, "y", "x"), { recursive: true });
    await expect(compressToZip(ctx, [join(root, "x"), join(root, "y", "x")], dest)).rejects.toThrow("same name");
  });

  test("a round trip through extract gives the same files", async () => {
    const src = join(root, "data");
    mkdirSync(join(src, "deep", "er"), { recursive: true });
    await Bun.write(join(src, "deep", "er", "f.bin"), new Uint8Array([0, 1, 2, 255]));
    const zip = await compressToZip(ctx, [src], dest);
    rmSync(src, { recursive: true });
    const out = await extractArchive(ctx, zip, dest);
    expect(out).toBe(join(dest, "data"));
    expect([...await Bun.file(join(out, "deep", "er", "f.bin")).bytes()]).toEqual([0, 1, 2, 255]);
    expect(existsSync(join(dest, "data.zip"))).toBe(true);
  });
});
