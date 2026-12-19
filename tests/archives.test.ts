import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ARCHIVE_LIMITS, archiveKind, archiveStem, compressToZip, extractArchive, listTar, listZip,
  reserveUniquePath, sanitizeExtracted, unsafeEntryName, type ArchiveLimits,
} from "../src/lib/archives";
import { makeTar, makeZip, unicodePathExtra } from "./archive-fixtures";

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
const ctx = { step: (s: string) => { lines.push(s); }, log: (s: string) => { lines.push(s); }, throwIfCancelled: () => {} };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "anpan-archives-"));
  dest = join(root, "dest");
  mkdirSync(dest);
  lines.length = 0;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Write `bytes` as `name` in the extraction folder and return its path. */
function put(name: string, bytes: Uint8Array): string {
  const path = join(dest, name);
  writeFileSync(path, bytes);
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
    writeFileSync(join(dest, "a.zip"), "keep");
    mkdirSync(join(dest, "a (2).zip"));
    symlinkSync("/nonexistent", join(dest, "a (3).zip"));
    const create = async (p: string) => { writeFileSync(p, "", { flag: "wx" }); };
    expect(await reserveUniquePath(dest, "a.zip", create, ".zip")).toBe(join(dest, "a (4).zip"));
    expect(readFileSync(join(dest, "a.zip"), "utf8")).toBe("keep");
  });
});

describe("reading the index", () => {
  test("a zip's entries, types and sizes", async () => {
    const path = put("x.zip", makeZip([
      { name: "dir/" }, { name: "dir/a.txt", data: "hello" }, { name: "link", symlinkTo: "dir/a.txt" },
    ]));
    expect(await listZip(path, DEFAULT_ARCHIVE_LIMITS)).toEqual([
      { name: "dir/", size: 0, type: "dir", encrypted: false, aliases: [] },
      { name: "dir/a.txt", size: 5, type: "file", encrypted: false, aliases: [] },
      { name: "link", size: 0, type: "symlink", encrypted: false, aliases: [] },
    ]);
  });

  test("a zip Bun wrote reads the same", async () => {
    const path = join(dest, "bun.zip");
    await Bun.Archive.write(path, { "a.txt": "abc", "d/b.txt": "defg" });
    const entries = await listZip(path, DEFAULT_ARCHIVE_LIMITS);
    expect(entries.map(e => [e.name, e.size])).toEqual([["a.txt", 3], ["d/b.txt", 4]]);
  });

  test("a tar's and a tar.gz's entries", async () => {
    const tar = makeTar([{ name: "d", type: "5" }, { name: "d/a.txt", data: "x".repeat(700) }, { name: "l", type: "2", linkname: "d/a.txt" }]);
    const plain = put("x.tar", tar);
    const gz = put("x.tar.gz", Bun.gzipSync(tar));
    for (const [path, isGz] of [[plain, false], [gz, true]] as const) {
      const entries = await listTar(path, isGz, DEFAULT_ARCHIVE_LIMITS);
      expect(entries.map(e => [e.name, e.type, e.size])).toEqual([["d", "dir", 0], ["d/a.txt", "file", 700], ["l", "symlink", 0]]);
    }
  });

  test("a file that is not an archive is refused by name", async () => {
    const path = put("fake.zip", new TextEncoder().encode("just text, no archive here"));
    await expect(listZip(path, DEFAULT_ARCHIVE_LIMITS)).rejects.toThrow("not a zip archive");
    const tar = put("fake.tar", new Uint8Array(2048).fill(65));
    await expect(listTar(tar, false, DEFAULT_ARCHIVE_LIMITS)).rejects.toThrow("not a tar archive");
  });
});

describe("extract refuses before writing anything", () => {
  /** Expect extraction to fail with `message`, leaving the folder and the disk untouched. */
  async function refused(name: string, bytes: Uint8Array, message: string, lim = DEFAULT_ARCHIVE_LIMITS) {
    const path = put(name, bytes);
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
    // 2,000 entries claiming 4 GB each, 8 TB in all: more than any test machine has free.
    // The size limit is lifted, so free space is what refuses it.
    const zip = makeZip(Array.from({ length: 2000 }, (_, i) => ({ name: `f${i}`, data: "x", declaredSize: 0xfffffffe })));
    await refused("huge.zip", zip, "Not enough free space", limits({ maxBytes: Number.MAX_SAFE_INTEGER }));
  });
});

describe("extract", () => {
  test("into a new folder named after the archive, then a numbered one, never replacing", async () => {
    const path = put("photos.zip", makeZip([{ name: "a.txt", data: "1" }, { name: "b.txt", data: "2" }]));
    writeFileSync(join(dest, "photos (2)"), "a file in the way");
    expect(await extractArchive(ctx, path, dest)).toBe(join(dest, "photos"));
    expect(await extractArchive(ctx, path, dest)).toBe(join(dest, "photos (3)"));
    expect(readFileSync(join(dest, "photos", "b.txt"), "utf8")).toBe("2");
    expect(readFileSync(join(dest, "photos (2)"), "utf8")).toBe("a file in the way");
    expect(tree(dest)).toEqual(["photos/", "photos/a.txt", "photos/b.txt", "photos (2)", "photos (3)/", "photos (3)/a.txt", "photos (3)/b.txt"]);
  });

  test("an archive holding one folder gives that folder, not folder/folder", async () => {
    const path = put("release-1.2.tar.gz", Bun.gzipSync(makeTar([{ name: "app", type: "5" }, { name: "app/run.sh", data: "#!/bin/sh\n", mode: 0o755 }])));
    expect(await extractArchive(ctx, path, dest)).toBe(join(dest, "app"));
    expect(statSync(join(dest, "app", "run.sh")).mode & 0o777).toBe(0o755);
  });

  test("links that stay inside are kept; ones that leave, and their chains, are not", async () => {
    writeFileSync(join(root, "secret"), "outside");
    const path = put("links.zip", makeZip([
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
    const path = put("app.tar", makeTar([
      { name: "app", type: "5" }, { name: "app/f", data: "f" },
      { name: "app/up", type: "2", linkname: ".." }, { name: "app/self", type: "2", linkname: "." },
    ]));
    const out = await extractArchive(ctx, path, dest);
    expect(out).toBe(join(dest, "app"));
    expect(readdirSync(out).sort()).toEqual(["f", "self"]);
    // Bun keeps it (it stays inside what Bun extracted to); the check after removes it.
    expect(lines).toContain("Removed 1 link or special file leading outside the folder");
  });

  test("hard links and devices in a tar are not created", async () => {
    writeFileSync(join(root, "victim"), "outside");
    const path = put("odd.tar", makeTar([
      { name: "hl", type: "1", linkname: join(root, "victim") },
      { name: "fifo", type: "6" },
      { name: "ok.txt", data: "ok" },
    ]));
    const out = await extractArchive(ctx, path, dest);
    expect(readdirSync(out)).toEqual(["ok.txt"]);
    expect(lines.some(l => l.includes("2 hard links or special files"))).toBe(true);
  });
});

describe("checking an extracted tree", () => {
  test("removes escaping and dangling links and special files, clears setuid", async () => {
    const t = join(root, "t");
    mkdirSync(join(t, "sub"), { recursive: true });
    writeFileSync(join(root, "secret"), "outside");
    writeFileSync(join(t, "file"), "x");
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
});

describe("compress", () => {
  test("one folder → <name>.zip with modes, times and empty folders; a second → <name> (2).zip", async () => {
    const src = join(root, "photos");
    mkdirSync(join(src, "empty"), { recursive: true });
    writeFileSync(join(src, "run.sh"), "#!/bin/sh\n");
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
    writeFileSync(join(root, "a.txt"), "a");
    mkdirSync(join(root, "d"));
    writeFileSync(join(root, "d", "b.txt"), "b");
    const zip = await compressToZip(ctx, [join(root, "a.txt"), join(root, "d")], dest);
    expect(zip).toBe(join(dest, "Archive.zip"));
    expect((await listZip(zip, DEFAULT_ARCHIVE_LIMITS)).map(e => e.name).sort()).toEqual(["a.txt", "d/", "d/b.txt"]);
  });

  test("symlinks are skipped, never followed out of the selection", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "secret"), "do not archive");
    const src = join(root, "src");
    mkdirSync(src);
    writeFileSync(join(src, "a.txt"), "a");
    symlinkSync(join(outside, "secret"), join(src, "file-link"));
    symlinkSync(outside, join(src, "dir-link"));

    const zip = await compressToZip(ctx, [src], dest);
    expect((await listZip(zip, DEFAULT_ARCHIVE_LIMITS)).map(e => e.name).sort()).toEqual(["src/", "src/a.txt"]);
    expect(lines).toContain("Skipping 2 symbolic links or special files");
    expect(await compressToZip(ctx, [join(src, "file-link")], dest).catch((e: Error) => e.message)).toContain("Nothing to compress");
  });

  test("too many entries is refused, and no zip is left behind", async () => {
    const src = join(root, "many");
    mkdirSync(src);
    for (let i = 0; i < 5; i++) writeFileSync(join(src, `f${i}`), "x");
    await expect(compressToZip(ctx, [src], dest, limits({ maxEntries: 4 }))).rejects.toThrow("More than the limit of 4");
    expect(readdirSync(dest)).toEqual([]);
  });

  test("two items with one name are refused", async () => {
    mkdirSync(join(root, "x"));
    mkdirSync(join(root, "y", "x"), { recursive: true });
    await expect(compressToZip(ctx, [join(root, "x"), join(root, "y", "x")], dest)).rejects.toThrow("same name");
  });

  test("a round trip through extract gives the same files", async () => {
    const src = join(root, "data");
    mkdirSync(join(src, "deep", "er"), { recursive: true });
    writeFileSync(join(src, "deep", "er", "f.bin"), new Uint8Array([0, 1, 2, 255]));
    const zip = await compressToZip(ctx, [src], dest);
    rmSync(src, { recursive: true });
    const out = await extractArchive(ctx, zip, dest);
    expect(out).toBe(join(dest, "data"));
    expect([...readFileSync(join(out, "deep", "er", "f.bin"))]).toEqual([0, 1, 2, 255]);
    expect(existsSync(join(dest, "data.zip"))).toBe(true);
  });
});
