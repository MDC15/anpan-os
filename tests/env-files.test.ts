/**
 * A stack's env files: `.env` and any `*.env` beside it, listed, read and written by name.
 *
 * anpan-os runs as root and takes the name from the request, so most of this is about what
 * it refuses: anything but a plain `*.env` basename, and any name that is a link or not a
 * regular file, for reading and writing alike. No Docker is involved.
 */
import { test, expect, describe, beforeAll, beforeEach, afterAll, spyOn } from "bun:test";
import { join, resolve } from "node:path";
import { mkdtempSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { chown, link, lstat, mkdir, open, readdir, rm, stat, symlink, chmod, writeFile, type FileHandle } from "node:fs/promises";
import * as fsPromises from "node:fs/promises";
import { createApp } from "../src/app";
import { TEST_JWT, loginAs } from "./helpers";
import { DEFAULT_ENV_FILE, envFileRefs, isEnvFileName, sortEnvFiles } from "../src/constants/env-file";
import { EnvFileError, MAX_ENV_FILE_BYTES, envTempName, listEnvFiles, readEnvFile, readEnvFileBytes, writeEnvFile } from "../src/lib/env-files";
import { envWorker, writeEnvFileAsOwner } from "../src/lib/file-worker/as-owner";
import { stackDir } from "../src/lib/stack-ops";
import { config } from "../src/config";
import { commands } from "../src/lib/commands";
import { jobs, processRunner } from "../src/lib/jobs";

const STACK = "envf-stack";
const dir = stackDir(STACK);
/** A file outside the stack folder that links in the folder point at; must never change. */
const outside = join(config.composeFolder, "..", "envf-outside.env");

beforeEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await Bun.write(outside, "SECRET=outside\n");
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(outside, { force: true });
});

/**
 * FileHandle's prototype, to watch what a save does through its handle. node:fs/promises
 * does not export the class, so it is taken from a handle.
 */
const fileHandleProto: FileHandle = await (async () => {
  const handle = await open(outside, "a");
  await handle.close();
  return Object.getPrototypeOf(handle) as FileHandle;
})();

/**
 * As if a save's new file came out with another owner than the one it should have, and
 * this process may not chown it: what a run as anyone but root meets with another's file.
 */
function ownerCannotBeGiven() {
  const real = fileHandleProto.stat as (this: FileHandle) => Promise<Stats>;
  const statSpy = spyOn(fileHandleProto, "stat").mockImplementation(async function (this: FileHandle) {
    const s = await real.call(this);
    return Object.assign(s, { uid: s.uid + 1 });
  } as FileHandle["stat"]);
  const chownSpy = spyOn(fileHandleProto, "chown").mockImplementation(async () => {
    throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
  });
  return { statSpy, chownSpy };
}

const modeOf = async (path: string) => (await stat(path)).mode & 0o777;

describe("env file names", () => {
  test("accepts .env and plain names ending in .env", () => {
    for (const name of [".env", "gopeed.env", "oidc.env", "admin.env", "my-app_2.env", ".secrets.env", "a.b.env"]) {
      expect(isEnvFileName(name)).toBe(true);
    }
  });

  test("refuses paths, traversal, NUL and names not ending in .env", () => {
    for (const name of [
      "", "env", ".env.local", "gopeed.env.bak", "gopeed", ".envrc", "x.ENV",
      "../.env", "../x.env", "..env", "...env", "a..env", "..", ".",
      "sub/x.env", "/etc/x.env", "sub\\x.env", "x\0.env", "x .env", " .env", ".env ", "x\n.env",
      `${"a".repeat(300)}.env`,
    ]) {
      expect(isEnvFileName(name)).toBe(false);
    }
  });

  test("sorts .env first, then by name", () => {
    expect(sortEnvFiles(["oidc.env", ".env", "admin.env", "oidc.env"])).toEqual([".env", "admin.env", "oidc.env"]);
  });

  test("env_file: in every form Compose takes, keeping only plain names in the folder", () => {
    const refs = envFileRefs({
      services: {
        a: { env_file: "gopeed.env" },
        b: { env_file: ["./gopeed.env", "oidc.env", "../up.env", "conf/x.env", "/etc/abs.env", "notes.txt"] },
        c: { env_file: [{ path: "./admin.env", required: false }, { path: 7 }] },
        d: { image: "nginx" },
      },
    });
    expect([...refs.entries()]).toEqual([
      ["gopeed.env", ["a", "b"]],
      ["oidc.env", ["b"]],
      ["admin.env", ["c"]],
    ]);
    expect(envFileRefs(null).size).toBe(0);
    expect(envFileRefs({ services: "nope" }).size).toBe(0);
  });
});

describe("listing", () => {
  test("regular *.env files, .env first; links, folders and other names are left out", async () => {
    await Bun.write(join(dir, ".env"), "A=1\n");
    await Bun.write(join(dir, "oidc.env"), "B=1\n");
    await Bun.write(join(dir, "gopeed.env"), "C=1\n");
    await Bun.write(join(dir, "notes.txt"), "x");
    await Bun.write(join(dir, "gopeed.env.bak"), "x");
    await mkdir(join(dir, "folder.env"));
    await symlink(outside, join(dir, "linked.env"));
    await Bun.write(join(dir, "docker-compose.yml"),
      "services:\n  web:\n    image: nginx\n    env_file:\n      - gopeed.env\n      - path: ./later.env\n        required: false\n      - ../escape.env\n");

    const listing = await listEnvFiles(dir);
    expect(listing).toEqual({
      files: [".env", "gopeed.env", "oidc.env"],
      referenced: [{ name: "gopeed.env", services: ["web"] }, { name: "later.env", services: ["web"] }],
    });
  });

  test("a folder that does not exist is null; a compose file that does not parse names nothing", async () => {
    expect(await listEnvFiles(join(dir, "nope"))).toBeNull();
    await Bun.write(join(dir, "docker-compose.yml"), "services: [unclosed");
    expect(await listEnvFiles(dir)).toEqual({ files: [], referenced: [] });
  });
});

describe("reading", () => {
  test("returns the content, or null when the file does not exist", async () => {
    await Bun.write(join(dir, "gopeed.env"), "TOKEN=abc\n");
    expect(await readEnvFile(dir, "gopeed.env")).toBe("TOKEN=abc\n");
    expect(await readEnvFile(dir, "missing.env")).toBeNull();
  });

  test("refuses a link and anything not a regular file", async () => {
    await symlink(outside, join(dir, "linked.env"));
    await mkdir(join(dir, "folder.env"));
    await expect(readEnvFile(dir, "linked.env")).rejects.toBeInstanceOf(EnvFileError);
    await expect(readEnvFile(dir, "folder.env")).rejects.toBeInstanceOf(EnvFileError);
  });

  test("refuses names that are not env file names", async () => {
    for (const name of ["../envf-outside.env", "docker-compose.yml", "..env"]) {
      await expect(readEnvFile(dir, name)).rejects.toMatchObject({ status: 422 });
    }
  });
});

describe("writing", () => {
  test("a new file is 0600", async () => {
    await writeEnvFile(dir, "new.env", "A=1\n");
    expect(await Bun.file(join(dir, "new.env")).text()).toBe("A=1\n");
    expect(await modeOf(join(dir, "new.env"))).toBe(0o600);
  });

  test("an existing file keeps its mode", async () => {
    await Bun.write(join(dir, "shared.env"), "OLD=1\n");
    await chmod(join(dir, "shared.env"), 0o640);
    await writeEnvFile(dir, "shared.env", "NEW=1\n");
    expect(await Bun.file(join(dir, "shared.env")).text()).toBe("NEW=1\n");
    expect(await modeOf(join(dir, "shared.env"))).toBe(0o640);
  });

  test("refuses a link, and the file it points at is left as it was", async () => {
    await symlink(outside, join(dir, "linked.env"));
    await expect(writeEnvFile(dir, "linked.env", "PWNED=1\n")).rejects.toBeInstanceOf(EnvFileError);
    expect(await Bun.file(outside).text()).toBe("SECRET=outside\n");
    expect((await lstat(join(dir, "linked.env"))).isSymbolicLink()).toBe(true);
  });

  test("refuses bad names and leaves nothing behind", async () => {
    for (const name of ["../envf-outside.env", "../../x.env", "sub/x.env", "x.txt", "..env"]) {
      await expect(writeEnvFile(dir, name, "X=1\n")).rejects.toMatchObject({ status: 422 });
    }
    expect(await Bun.file(outside).text()).toBe("SECRET=outside\n");
    expect(await readdir(dir)).toEqual([]);
  });

  test("leaves no temporary file behind", async () => {
    await writeEnvFileAsOwner(dir, ".env", "A=1\n");
    await writeEnvFileAsOwner(dir, ".env", "A=2\n");
    expect(await readdir(dir)).toEqual([".env"]);
  });

  test("an existing file is replaced whole: a new file, with the old one's mode and owner, renamed over it", async () => {
    const path = join(dir, "shared.env");
    await Bun.write(path, "OLD=1\nLONGER=old content\n");
    await chmod(path, 0o640);
    const before = await stat(path);
    await writeEnvFileAsOwner(dir, "shared.env", "NEW=1\n");
    const after = await stat(path);
    expect(await Bun.file(path).text()).toBe("NEW=1\n");
    expect(after.ino).not.toBe(before.ino);
    expect(after.mode & 0o777).toBe(0o640);
    expect([after.uid, after.gid]).toEqual([before.uid, before.gid]);
    expect(await readdir(dir)).toEqual(["shared.env"]);
  });

  test("a link, a folder, a FIFO or a file with another hard link is refused, with nothing written", async () => {
    await link(outside, join(dir, "linked.env"));
    await symlink(outside, join(dir, "sym.env"));
    await mkdir(join(dir, "folder.env"));
    const fifo = Bun.spawnSync(["mkfifo", join(dir, "fifo.env")]).exitCode === 0;
    await expect(writeEnvFile(dir, "linked.env", "PWNED=1\n")).rejects.toThrow(/other hard links/);
    for (const name of ["sym.env", "folder.env", ...(fifo ? ["fifo.env"] : [])]) {
      await expect(writeEnvFile(dir, name, "PWNED=1\n")).rejects.toThrow(/is a link or not a regular file/);
    }
    expect(await Bun.file(outside).text()).toBe("SECRET=outside\n");
    expect((await readdir(dir)).sort()).toEqual(["fifo.env", "folder.env", "linked.env", "sym.env"].filter(n => fifo || n !== "fifo.env"));
  });

  test("a save whose handle fails to close after the rename still returns the identity of the file it put in place", async () => {
    const path = join(dir, "made.env");
    // Closed for real, then reported as failed: no handle is left open for the collector.
    const realClose = fileHandleProto.close as (this: FileHandle) => Promise<void>;
    const close = spyOn(fileHandleProto, "close").mockImplementation(async function (this: FileHandle) {
      await realClose.call(this);
      throw Object.assign(new Error("EIO: close failed"), { code: "EIO" });
    });
    let id: string;
    try {
      id = await writeEnvFile(dir, "made.env", "NEW=1\n");
    } finally {
      close.mockRestore();
    }
    const now = await lstat(path, { bigint: true });
    expect(id).toBe(`${now.dev}:${now.ino}:${now.ctimeNs}`);
    expect(await Bun.file(path).text()).toBe("NEW=1\n");
  });

  test("a file that belongs to another user is refused: its owner is never changed by a save", async () => {
    const path = join(dir, "theirs.env");
    await Bun.write(path, "OLD=1\n");
    // As if the file were another user's: this process runs as someone else (not root).
    const owner = (await stat(path)).uid;
    const euid = spyOn(process, "geteuid").mockReturnValue(owner + 1);
    try {
      await expect(writeEnvFile(dir, "theirs.env", "NEW=1\n")).rejects.toThrow(/belongs to another user; change its owner first/);
    } finally {
      euid.mockRestore();
    }
    expect(await Bun.file(path).text()).toBe("OLD=1\n");
    expect(await readdir(dir)).toEqual(["theirs.env"]);
  });

  // Root may write any file, so a read-only one is saved as before: nothing to refuse.
  const userTest = process.geteuid?.() === 0 ? test.skip : test;

  userTest("a read-only file is refused before anything is written, as a write to it would be", async () => {
    const path = join(dir, "locked.env");
    await Bun.write(path, "OLD=1\n");
    await chmod(path, 0o400);
    const before = await stat(path);
    const err = await writeEnvFile(dir, "locked.env", "NEW=1\n").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EnvFileError);
    expect(err).toMatchObject({ status: 422, message: "locked.env is read-only; it was not saved" });
    // Not replaced by a rename either: the same file, as it was, and no temporary one beside it.
    expect((await stat(path)).ino).toBe(before.ino);
    expect(await Bun.file(path).text()).toBe("OLD=1\n");
    expect(await readdir(dir)).toEqual(["locked.env"]);
  });

  test("content over the limit is refused before anything is asked of anyone, counted in bytes", async () => {
    const worker = spyOn(envWorker, "run");
    try {
      // Fewer characters than the limit, but more bytes: ü is two in UTF-8.
      const wide = "ü".repeat(MAX_ENV_FILE_BYTES / 2 + 1);
      for (const content of ["A=".padEnd(MAX_ENV_FILE_BYTES + 1, "x"), wide]) {
        const err = await writeEnvFileAsOwner(dir, "big.env", content).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(EnvFileError);
        expect(err).toMatchObject({ status: 422 });
        expect((err as Error).message).toContain(`at most ${MAX_ENV_FILE_BYTES} (1 MiB)`);
      }
      expect(worker).not.toHaveBeenCalled();
      expect(await readdir(dir)).toEqual([]);
      // At the limit exactly is saved.
      await writeEnvFileAsOwner(dir, "big.env", "A=".padEnd(MAX_ENV_FILE_BYTES, "x"));
      expect(Bun.file(join(dir, "big.env")).size).toBe(MAX_ENV_FILE_BYTES);
    } finally {
      worker.mockRestore();
    }
  });

  test("a write bound to the owner it was read as is refused once the folder is someone else's", async () => {
    await Bun.write(join(dir, ".env"), "NOW=1\n");
    const owner = (await stat(dir)).uid;
    const err = await writeEnvFileAsOwner(dir, ".env", "OLD=1\n", owner + 1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EnvFileError);
    expect((err as Error).message).toContain(`read as the stack folder's owner, uid ${owner + 1}, and the folder now belongs to uid ${owner}`);
    expect(await Bun.file(join(dir, ".env")).text()).toBe("NOW=1\n");
    // The owner it was read as gets it.
    await writeEnvFileAsOwner(dir, ".env", "OLD=1\n", owner);
    expect(await Bun.file(join(dir, ".env")).text()).toBe("OLD=1\n");
  });

  test("a write that fails before its rename leaves the old file byte for byte, and no temporary file", async () => {
    const path = join(dir, "half.env");
    const old = Buffer.from("OLD=1\nKEEP=2\n\u00ff\n");
    await writeFile(path, old);
    // Failed at each step before the rename: the content's write, its sync, the rename itself.
    const failures = [
      () => spyOn(fileHandleProto, "write").mockRejectedValue(Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })),
      () => spyOn(fileHandleProto, "sync").mockRejectedValue(Object.assign(new Error("EIO: i/o error"), { code: "EIO" })),
      () => spyOn(fsPromises, "rename").mockRejectedValue(Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" })),
    ];
    for (const fail of failures) {
      const spy = fail();
      try {
        await expect(writeEnvFile(dir, "half.env", "NEW=a longer value\n")).rejects.toThrow(/ENOSPC|EIO/);
      } finally {
        spy.mockRestore();
      }
      expect((await Bun.file(path).bytes()).toString()).toBe(new Uint8Array(old).toString());
      expect(await readdir(dir)).toEqual(["half.env"]);
    }
  });

  test("a new file that cannot be written is not left behind", async () => {
    const spy = spyOn(fileHandleProto, "write").mockRejectedValue(Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }));
    // The folder is this process's own, so the save runs in this process, where the spy reaches
    // it; a worker subprocess would not be spied on, and the test would pass for no reason.
    const worker = spyOn(envWorker, "run");
    try {
      await expect(writeEnvFileAsOwner(dir, "fresh.env", "A=1\n")).rejects.toThrow("ENOSPC");
      expect(worker).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      worker.mockRestore();
    }
    expect(await readdir(dir)).toEqual([]);
  });

  test("the temporary name is never an env file's, and never listed", async () => {
    const tmp = envTempName(".env");
    expect(tmp).toMatch(/^\.\.env\.anpan-tmp-[0-9a-f]{32}$/);
    expect(isEnvFileName(tmp)).toBe(false);
    expect(isEnvFileName(envTempName(`${"a".repeat(196)}.env`))).toBe(false);
    // As a write killed before its rename leaves it: beside the file, and not offered.
    await Bun.write(join(dir, ".env"), "A=1\n");
    await Bun.write(join(dir, tmp), "A=2\n");
    expect((await listEnvFiles(dir))?.files).toEqual([".env"]);
  });

  test("mode and owner go to the file written, even when its entry is swapped for a link", async () => {
    await writeFile(join(dir, "shared.env"), "OLD=1\n");
    await chmod(join(dir, "shared.env"), 0o640);
    await chmod(outside, 0o604);
    const before = await stat(outside);
    // Once the content is written, someone with write access to the folder replaces the
    // temporary file's entry with a link to a file outside it.
    const realSync = fileHandleProto.sync;
    const sync = spyOn(fileHandleProto, "sync").mockImplementation(async function (this: FileHandle) {
      await realSync.call(this);
      const tmp = (await readdir(dir)).find(n => n.includes(".anpan-tmp-"));
      if (!tmp) return;
      await rm(join(dir, tmp));
      await symlink(outside, join(dir, tmp));
    });
    try {
      await writeEnvFile(dir, "shared.env", "NEW=1\n");
    } finally {
      sync.mockRestore();
    }
    const after = await stat(outside);
    expect(after.mode & 0o777).toBe(0o604);
    expect([after.uid, after.gid]).toEqual([before.uid, before.gid]);
    expect(await Bun.file(outside).text()).toBe("SECRET=outside\n");
  });

  test("an owner that cannot be kept fails the save, and leaves the file and no temporary one", async () => {
    await writeFile(join(dir, "theirs.env"), "OLD=1\n");
    // As if the new file came out with another owner than the old one, which only root may change.
    const { statSpy, chownSpy } = ownerCannotBeGiven();
    try {
      await expect(writeEnvFile(dir, "theirs.env", "NEW=1\n")).rejects.toThrow(/cannot keep that owner/);
      expect(chownSpy).toHaveBeenCalled();
    } finally {
      statSpy.mockRestore();
      chownSpy.mockRestore();
    }
    expect(await Bun.file(join(dir, "theirs.env")).text()).toBe("OLD=1\n");
    expect(await readdir(dir)).toEqual(["theirs.env"]);
  });

  test("saves of one file at once each land whole, so it ends as one of them", async () => {
    const path = join(dir, "busy.env");
    await Bun.write(path, "OLD=1\n");
    const values = Array.from({ length: 12 }, (_, i) => `V${i}=${"x".repeat((i * 37) % 200)}\n`);
    await Promise.all(values.map(v => writeEnvFileAsOwner(dir, "busy.env", v)));
    expect(values).toContain(await Bun.file(path).text());
    const fresh = join(dir, "fresh.env");
    await Promise.all(values.map(v => writeEnvFileAsOwner(dir, "fresh.env", v)));
    expect(values).toContain(await Bun.file(fresh).text());
    expect((await readdir(dir)).sort()).toEqual(["busy.env", "fresh.env"]);
  });

  test("a new file takes the stack folder's owner, and stays 0600", async () => {
    const isRoot = process.getuid?.() === 0;
    // As root, a folder owned by someone else, as stack folders on a real host are.
    if (isRoot) await chown(dir, 1000, 1000);
    await writeEnvFile(dir, "fresh.env", "A=1\n");
    const made = await stat(join(dir, "fresh.env"));
    expect(made.mode & 0o777).toBe(0o600);
    // Only root can give a file to another uid; a test run as anyone else checks the
    // save went through, with the folder (its own) as the owner.
    const folder = await stat(dir);
    if (isRoot) expect([made.uid, made.gid]).toEqual([folder.uid, folder.gid]);
    else expect(made.uid).toBe(folder.uid);
  });

  test("a new file the folder's owner cannot be given stays the writer's, and is saved", async () => {
    const { statSpy, chownSpy } = ownerCannotBeGiven();
    try {
      await writeEnvFile(dir, "fresh.env", "A=1\n");
      expect(chownSpy).toHaveBeenCalled();
    } finally {
      statSpy.mockRestore();
      chownSpy.mockRestore();
    }
    expect(await Bun.file(join(dir, "fresh.env")).text()).toBe("A=1\n");
    expect(await modeOf(join(dir, "fresh.env"))).toBe(0o600);
    expect(await readdir(dir)).toEqual(["fresh.env"]);
  });

  test("a file already owned as a new one would be is saved without a chown", async () => {
    await Bun.write(join(dir, "mine.env"), "OLD=1\n");
    const chownSpy = spyOn(fileHandleProto, "chown");
    try {
      await writeEnvFile(dir, "mine.env", "NEW=1\n");
      expect(chownSpy).not.toHaveBeenCalled();
    } finally {
      chownSpy.mockRestore();
    }
    expect(await Bun.file(join(dir, "mine.env")).text()).toBe("NEW=1\n");
  });
});

describe("reading back", () => {
  test("a larger file is refused after reading at most the limit and one byte more", async () => {
    await Bun.write(join(dir, ".env"), "A=".padEnd(1_000_000, "x"));
    const reads: number[] = [];
    const realRead = fileHandleProto.read as (...a: unknown[]) => Promise<{ bytesRead: number }>;
    const readSpy = spyOn(fileHandleProto, "read").mockImplementation((async function (this: FileHandle, ...args: unknown[]) {
      reads.push(args[2] as number);
      return realRead.apply(this, args);
    }) as unknown as FileHandle["read"]);
    const readFileSpy = spyOn(fileHandleProto, "readFile");
    try {
      await expect(readEnvFileBytes(dir, ".env", 10)).rejects.toThrow(/larger than/);
      expect(reads.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(11);
      expect(readFileSpy).not.toHaveBeenCalled();
      // Across several chunks too: never more than the limit and one byte asked for.
      reads.length = 0;
      await expect(readEnvFileBytes(dir, ".env", 200_000)).rejects.toThrow(/larger than/);
      expect(reads.reduce((a, b) => a + b, 0)).toBe(200_001);
      expect(readFileSpy).not.toHaveBeenCalled();
    } finally {
      readSpy.mockRestore();
      readFileSpy.mockRestore();
    }
    // At the limit exactly is fine, and so is nothing.
    expect((await readEnvFileBytes(dir, ".env", 1_000_000))?.length).toBe(1_000_000);
    await Bun.write(join(dir, "empty.env"), "");
    expect((await readEnvFileBytes(dir, "empty.env", 0))?.length).toBe(0);
  });

  test("a file that grows after it was looked at is still never loaded past the limit", async () => {
    await Bun.write(join(dir, ".env"), "A=1\n");
    // As if its owner grew it right after the stat: the stat still says it is small.
    const realStat = fileHandleProto.stat as (this: FileHandle) => Promise<Stats>;
    const statSpy = spyOn(fileHandleProto, "stat").mockImplementation(async function (this: FileHandle) {
      const s = await realStat.call(this);
      await Bun.write(join(dir, ".env"), "A=".padEnd(300_000, "x"));
      return s;
    } as FileHandle["stat"]);
    const readFileSpy = spyOn(fileHandleProto, "readFile");
    try {
      await expect(readEnvFileBytes(dir, ".env", 10)).rejects.toThrow(/larger than/);
      expect(readFileSpy).not.toHaveBeenCalled();
    } finally {
      statSpy.mockRestore();
      readFileSpy.mockRestore();
    }
  });
});

describe("routes", () => {
  const app = createApp(TEST_JWT);
  let cookie = "";
  beforeAll(async () => { cookie = await loginAs(); });

  async function call(method: string, path: string, body?: unknown) {
    const res = await app.handle(new Request(`http://localhost${path}`, {
      method,
      headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  }
  const base = `/api/compose/stacks/${STACK}`;

  test("GET envfiles lists the stack's env files, their folder, and whether Files may open it", async () => {
    await Bun.write(join(dir, ".env"), "A=1\n");
    await Bun.write(join(dir, "gopeed.env"), "B=1\n");
    const res = await call("GET", `${base}/envfiles`);
    expect(res.status).toBe(200);
    expect(res.body.files).toEqual([".env", "gopeed.env"]);
    expect(res.body.dir).toBe(resolve(dir));
    expect(res.body.browsable).toBe(true);   // filesRoot is "/" here
    expect((await call("GET", "/api/compose/stacks/envf-none/envfiles")).status).toBe(404);
  });

  test("GET envfile reads .env only; GET envfiles/:file reads the file it names", async () => {
    await Bun.write(join(dir, DEFAULT_ENV_FILE), "A=1\n");
    await Bun.write(join(dir, "gopeed.env"), "B=1\n");
    expect((await call("GET", `${base}/envfile`)).body).toEqual({ content: "A=1\n" });
    // A query on the .env route names nothing: it is not read as a file name.
    expect((await call("GET", `${base}/envfile?file=gopeed.env`)).body).toEqual({ content: "A=1\n" });
    expect((await call("GET", `${base}/envfiles/gopeed.env`)).body).toEqual({ content: "B=1\n" });
    expect((await call("GET", `${base}/envfiles/.env`)).body).toEqual({ content: "A=1\n" });
    expect((await call("GET", `${base}/envfiles/missing.env`)).status).toBe(404);
  });

  test("GET refuses an env file that is not UTF-8, so the editor never saves it back changed", async () => {
    // Read leniently, 0xFF would show as U+FFFD and a save would write EF BF BD in its place.
    await Bun.write(join(dir, "latin.env"), new Uint8Array([0x41, 0x3d, 0xff, 0x0a]));
    const res = await call("GET", `${base}/envfiles/latin.env`);
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).toContain("not UTF-8 text");
    expect(await Bun.file(join(dir, "latin.env")).bytes()).toEqual(new Uint8Array([0x41, 0x3d, 0xff, 0x0a]));
  });

  test("PUT envfile writes .env; PUT envfiles/:file the file it names, keeping its mode", async () => {
    expect((await call("PUT", `${base}/envfile`, { content: "A=2\n" })).status).toBe(200);
    expect(await Bun.file(join(dir, ".env")).text()).toBe("A=2\n");
    expect(await modeOf(join(dir, ".env"))).toBe(0o600);

    await Bun.write(join(dir, "oidc.env"), "OLD=1\n");
    await chmod(join(dir, "oidc.env"), 0o640);
    expect((await call("PUT", `${base}/envfiles/oidc.env`, { content: "NEW=1\n" })).status).toBe(200);
    expect(await Bun.file(join(dir, "oidc.env")).text()).toBe("NEW=1\n");
    expect(await modeOf(join(dir, "oidc.env"))).toBe(0o640);
  });

  test("PUT refuses a read-only file and content over 1 MiB with 422, and writes nothing", async () => {
    const big = await call("PUT", `${base}/envfiles/big.env`, { content: "A=".padEnd(MAX_ENV_FILE_BYTES + 1, "x") });
    expect(big.status).toBe(422);
    expect(big.body.error).toContain("1 MiB");
    expect(await readdir(dir)).toEqual([]);
    if (process.geteuid?.() === 0) return;   // root writes a read-only file anyway
    await Bun.write(join(dir, "locked.env"), "OLD=1\n");
    await chmod(join(dir, "locked.env"), 0o400);
    const locked = await call("PUT", `${base}/envfiles/locked.env`, { content: "NEW=1\n" });
    expect(locked).toEqual({ status: 422, body: { error: "locked.env is read-only; it was not saved" } });
    expect(await Bun.file(join(dir, "locked.env")).text()).toBe("OLD=1\n");
  });

  test("traversal, separators and other names are refused with 422, for reading and writing", async () => {
    for (const file of ["..%2Fenvf-outside.env", "sub%2Fx.env", "docker-compose.yml", "..env", "x%00.env", "x%20.env"]) {
      expect((await call("GET", `${base}/envfiles/${file}`)).status).toBe(422);
      expect((await call("PUT", `${base}/envfiles/${file}`, { content: "X=1\n" })).status).toBe(422);
    }
    expect(await Bun.file(outside).text()).toBe("SECRET=outside\n");
    expect(await readdir(dir)).toEqual([]);
  });

  test("a link is neither read nor written through", async () => {
    await symlink(outside, join(dir, "linked.env"));
    expect((await call("GET", `${base}/envfiles/linked.env`)).status).toBe(422);
    expect((await call("PUT", `${base}/envfiles/linked.env`, { content: "PWNED=1\n" })).status).toBe(422);
    expect(await Bun.file(outside).text()).toBe("SECRET=outside\n");
  });

  test("PUT is refused with the job while a job holds the stack", async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const job = jobs.start({ kind: "redeploy", title: `Redeploy ${STACK}`, stack: STACK }, () => gate);
    if (!job.ok) throw new Error("not started");
    try {
      for (const path of [`${base}/envfile`, `${base}/envfiles/oidc.env`]) {
        const res = await call("PUT", path, { content: "X=1\n" });
        expect(res.status).toBe(409);
        expect((res.body.job as { id: string }).id).toBe(job.job.id);
      }
      expect(await readdir(dir)).toEqual([]);
    } finally {
      release();
    }
  });

  test("a PUT that fails never undoes a PUT that succeeded while it waited", async () => {
    const path = join(dir, "race.env");
    await Bun.write(path, "OLD=1\n");
    // The successful PUT stalls in its write, holding the file, until the failing one is
    // waiting behind it; the failing one's write then fails.
    let writing!: () => void;
    const started = new Promise<void>(r => { writing = r; });
    let letWrite!: () => void;
    const gate = new Promise<void>(r => { letWrite = r; });
    let gated = false;
    const realWrite = fileHandleProto.write as (...a: Parameters<FileHandle["write"]>) => ReturnType<FileHandle["write"]>;
    const spy = spyOn(fileHandleProto, "write").mockImplementation(async function (this: FileHandle, ...args: Parameters<FileHandle["write"]>) {
      const text = Buffer.isBuffer(args[0]) ? args[0].toString() : "";
      if (text === "FAIL=1\n") throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      if (text === "OK=1\n" && !gated) {
        gated = true;
        writing();
        await gate;
      }
      return realWrite.apply(this, args);
    } as FileHandle["write"]);
    try {
      const ok = call("PUT", `${base}/envfiles/race.env`, { content: "OK=1\n" });
      await started;
      const failing = call("PUT", `${base}/envfiles/race.env`, { content: "FAIL=1\n" });
      await Bun.sleep(50);
      letWrite();
      expect((await ok).status).toBe(200);
      expect((await failing).status).toBe(500);
    } finally {
      letWrite();
      spy.mockRestore();
    }
    expect(await Bun.file(path).text()).toBe("OK=1\n");
  });

  test("a redeploy started during a PUT waits for it, so its rollback cannot erase the write", async () => {
    await Bun.write(join(dir, "docker-compose.yml"), "services:\n  web:\n    image: nginx\n");
    await Bun.write(join(dir, "oidc.env"), "OLD=1\n");
    // The PUT's write stalls until the redeploy has been started.
    let writing!: () => void;
    const started = new Promise<void>(r => { writing = r; });
    let letWrite!: () => void;
    const gate = new Promise<void>(r => { letWrite = r; });
    const realWrite = fileHandleProto.write;
    const spies = [
      spyOn(fileHandleProto, "write").mockImplementation(async function (this: FileHandle, ...args: Parameters<FileHandle["write"]>) {
        writing();
        await gate;
        return (realWrite as (...a: Parameters<FileHandle["write"]>) => ReturnType<FileHandle["write"]>).apply(this, args);
      } as FileHandle["write"]),
      // Docker faked: there, and refusing the new files, so the redeploy rolls back.
      spyOn(commands, "isAvailable").mockResolvedValue(true),
      spyOn(processRunner, "capture").mockResolvedValue({ code: 1, stdout: "", stderr: "rejected" }),
    ];
    try {
      const put = call("PUT", `${base}/envfiles/oidc.env`, { content: "PUT=1\n" });
      await started;
      const deploy = await call("PUT", `${base}/file`, {
        content: "services:\n  web:\n    image: nginx\n", envFiles: { "oidc.env": "DEPLOY=1\n" },
      });
      expect(deploy.status).toBe(202);
      letWrite();
      expect((await put).status).toBe(200);
      const id = (deploy.body.job as { id: string }).id;
      for (let i = 0; i < 400 && jobs.get(id)?.job.status === "running"; i++) await Bun.sleep(5);
      expect(jobs.get(id)?.job.status).toBe("failed");
      // The redeploy saw the PUT's content as the file before it, and put that back.
      expect(await Bun.file(join(dir, "oidc.env")).text()).toBe("PUT=1\n");
      expect((await readdir(dir)).sort()).toEqual(["docker-compose.yml", "oidc.env"]);
    } finally {
      letWrite();
      for (const spy of spies) spy.mockRestore();
    }
  });

  test("a redeploy puts back the old bytes of a file it changed, and removes one it created", async () => {
    await Bun.write(join(dir, "docker-compose.yml"), "services:\n  web:\n    image: nginx\n");
    await Bun.write(join(dir, "oidc.env"), "OLD=1\n");
    await chmod(join(dir, "oidc.env"), 0o640);
    const spies = [
      spyOn(commands, "isAvailable").mockResolvedValue(true),
      spyOn(processRunner, "capture").mockResolvedValue({ code: 1, stdout: "", stderr: "rejected" }),
    ];
    try {
      const deploy = await call("PUT", `${base}/file`, {
        content: "services:\n  web:\n    image: nginx\n", envFiles: { "oidc.env": "DEPLOY=1\n", "made.env": "NEW=1\n" },
      });
      expect(deploy.status).toBe(202);
      const id = (deploy.body.job as { id: string }).id;
      for (let i = 0; i < 400 && jobs.get(id)?.job.status === "running"; i++) await Bun.sleep(5);
      expect(jobs.get(id)?.job.status).toBe("failed");
      expect(jobs.get(id)?.log.some(l => l.startsWith("Restored the previous compose and env files"))).toBe(true);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(await Bun.file(join(dir, "oidc.env")).text()).toBe("OLD=1\n");
    expect(await modeOf(join(dir, "oidc.env"))).toBe(0o640);
    expect((await readdir(dir)).sort()).toEqual(["docker-compose.yml", "oidc.env"]);
  });

  test("a redeploy whose env write is refused leaves that name out of its rollback", async () => {
    await Bun.write(join(dir, "docker-compose.yml"), "services:\n  web:\n    image: nginx\n");
    // Readable, so the redeploy takes its snapshot; refused when written, before a byte goes in.
    await link(outside, join(dir, "linked.env"));
    const spies = [
      spyOn(commands, "isAvailable").mockResolvedValue(true),
      spyOn(processRunner, "capture").mockResolvedValue({ code: 1, stdout: "", stderr: "rejected" }),
    ];
    let log: string[];
    try {
      const deploy = await call("PUT", `${base}/file`, {
        content: "services:\n  web:\n    image: nginx\n", envFiles: { "linked.env": "PWNED=1\n" },
      });
      const id = (deploy.body.job as { id: string }).id;
      for (let i = 0; i < 400 && jobs.get(id)?.job.status === "running"; i++) await Bun.sleep(5);
      expect(jobs.get(id)?.job.status).toBe("failed");
      expect(jobs.get(id)?.job.error).toMatch(/other hard links/);
      log = jobs.get(id)?.log ?? [];
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    // The rollback put back the compose file only; it did not try the refused env file again.
    expect(log.some(line => line.includes("linked.env") && line.startsWith("Restored"))).toBe(false);
    expect(log.some(line => line.startsWith("Could not put back"))).toBe(false);
    expect(await Bun.file(outside).text()).toBe("SECRET=outside\n");
  });

  test("PUT into a stack with no folder is 404, and makes no folder", async () => {
    await rm(stackDir("envf-none"), { recursive: true, force: true });
    expect((await call("PUT", "/api/compose/stacks/envf-none/envfile", { content: "A=1\n" })).status).toBe(404);
    expect((await call("PUT", "/api/compose/stacks/envf-none/envfiles/x.env", { content: "A=1\n" })).status).toBe(404);
    expect(await stat(stackDir("envf-none")).then(() => true, () => false)).toBe(false);
  });

  test("a deploy with an env file name that is not one is refused before any job", async () => {
    await Bun.write(join(dir, "docker-compose.yml"), "services:\n  web:\n    image: nginx\n");
    // The deploy route needs Docker; say it is there, without asking the real one.
    const available = spyOn(commands, "isAvailable").mockResolvedValue(true);
    try {
      for (const envFiles of [{ "../x.env": "A=1\n" }, { ".env": "A=1\n" }, { "x.txt": "A=1\n" }]) {
        const res = await call("PUT", `${base}/file`, { content: "services:\n  web:\n    image: nginx\n", envFiles });
        expect(res.status).toBe(422);
        expect(res.body.job).toBeUndefined();
      }
    } finally {
      available.mockRestore();
    }
    expect(await readdir(dir)).toEqual(["docker-compose.yml"]);
  });

  test("a deploy with env file names that differ only in case is refused before any job", async () => {
    await Bun.write(join(dir, "docker-compose.yml"), "services:\n  web:\n    image: nginx\n");
    const available = spyOn(commands, "isAvailable").mockResolvedValue(true);
    try {
      const envFiles = { "app.env": "A=1\n", "APP.env": "A=2\n" };
      const res = await call("PUT", `${base}/file`, { content: "services:\n  web:\n    image: nginx\n", envFiles });
      expect(res.status).toBe(422);
      expect(res.body.error).toContain("differ only in case");
      expect(res.body.job).toBeUndefined();
    } finally {
      available.mockRestore();
    }
    expect(await readdir(dir)).toEqual(["docker-compose.yml"]);
  });

  test("a stack named in another case than its folder is 404, for reading and writing", async () => {
    // A job holds the stack by name as given, so `ENVF-STACK` must not reach the folder
    // `envf-stack`, as it would on a case-insensitive filesystem.
    await Bun.write(join(dir, DEFAULT_ENV_FILE), "A=1\n");
    const other = `/api/compose/stacks/${STACK.toUpperCase()}`;
    expect((await call("GET", `${other}/envfile`)).status).toBe(404);
    expect((await call("GET", `${other}/envfiles/.env`)).status).toBe(404);
    expect((await call("PUT", `${other}/envfile`, { content: "A=2\n" })).status).toBe(404);
    expect((await call("PUT", `${other}/envfiles/x.env`, { content: "X=1\n" })).status).toBe(404);
    expect((await call("GET", `${other}/envfiles`)).status).toBe(404);
    expect(await readdir(dir)).toEqual([DEFAULT_ENV_FILE]);
    expect(await Bun.file(join(dir, DEFAULT_ENV_FILE)).text()).toBe("A=1\n");
  });

  test("a redeploy of a stack named in another case than its folder is 404, before any job", async () => {
    await Bun.write(join(dir, "docker-compose.yml"), "services:\n  web:\n    image: nginx\n");
    const available = spyOn(commands, "isAvailable").mockResolvedValue(true);
    try {
      const res = await call("PUT", `/api/compose/stacks/${STACK.toUpperCase()}/file`, {
        content: "services:\n  web:\n    image: nginx\n", envFiles: { "x.env": "X=1\n" },
      });
      expect(res.status).toBe(404);
      expect(res.body.job).toBeUndefined();
    } finally {
      available.mockRestore();
    }
    expect(await readdir(dir)).toEqual(["docker-compose.yml"]);
  });

  test("a stack folder that links out of the compose folder is 404 everywhere; one linking inside is followed", async () => {
    // As if someone made `envf-link` in the compose folder point at a folder elsewhere:
    // nothing reached through it may be listed, read or written.
    const away = join(config.composeFolder, "..", "envf-away");
    const link = join(config.composeFolder, "envf-link");
    const inner = join(config.composeFolder, "envf-inner-link");
    await rm(away, { recursive: true, force: true });
    await mkdir(away, { recursive: true });
    await Bun.write(join(away, DEFAULT_ENV_FILE), "SECRET=away\n");
    await Bun.write(join(away, "docker-compose.yml"), "services:\n  web:\n    image: nginx\n");
    await rm(link, { force: true });
    await symlink(resolve(away), link);
    await rm(inner, { force: true });
    await symlink(resolve(dir), inner);
    await Bun.write(join(dir, DEFAULT_ENV_FILE), "A=1\n");
    const available = spyOn(commands, "isAvailable").mockResolvedValue(true);
    try {
      const out = "/api/compose/stacks/envf-link";
      expect((await call("GET", `${out}/envfiles`)).status).toBe(404);
      expect((await call("GET", `${out}/envfile`)).status).toBe(404);
      expect((await call("GET", `${out}/envfiles/.env`)).status).toBe(404);
      expect((await call("PUT", `${out}/envfile`, { content: "A=2\n" })).status).toBe(404);
      expect((await call("PUT", `${out}/envfiles/x.env`, { content: "X=1\n" })).status).toBe(404);
      const deploy = await call("PUT", `${out}/file`, {
        content: "services:\n  web:\n    image: nginx\n", env: "A=3\n", envFiles: { "y.env": "Y=1\n" },
      });
      expect(deploy.status).toBe(404);
      expect(deploy.body.job).toBeUndefined();
      expect((await readdir(away)).sort()).toEqual([DEFAULT_ENV_FILE, "docker-compose.yml"]);
      expect(await Bun.file(join(away, DEFAULT_ENV_FILE)).text()).toBe("SECRET=away\n");

      // A link that stays inside the compose folder is a stack like any other.
      expect((await call("GET", "/api/compose/stacks/envf-inner-link/envfile")).body).toEqual({ content: "A=1\n" });
    } finally {
      available.mockRestore();
      await rm(link, { force: true });
      await rm(inner, { force: true });
      await rm(away, { recursive: true, force: true });
    }
  });
});

test("a read-back never loads more than it is to compare: a larger file is refused before it is read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "anpan-env-readback-"));
  await Bun.write(join(dir, ".env"), "A=1234567890\n");
  await expect(readEnvFileBytes(dir, ".env", 5)).rejects.toThrow(/larger than/);
  expect((await readEnvFileBytes(dir, ".env", 13))?.toString()).toBe("A=1234567890\n");
  expect((await readEnvFileBytes(dir, ".env"))?.toString()).toBe("A=1234567890\n");
  await rm(dir, { recursive: true, force: true });
});
