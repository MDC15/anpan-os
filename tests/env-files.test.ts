/**
 * A stack's env files: `.env` and any `*.env` beside it, listed, read and written by name.
 *
 * anpan-os runs as root and takes the name from the request, so most of this is about what
 * it refuses: anything but a plain `*.env` basename, and any name that is a link or not a
 * regular file, for reading and writing alike. No Docker is involved.
 */
import { test, expect, describe, beforeAll, beforeEach, afterAll, spyOn } from "bun:test";
import { join, resolve } from "node:path";
import { constants, mkdtempSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { chown, link, lstat, mkdir, open, readdir, rename, rm, stat, symlink, chmod, type FileHandle } from "node:fs/promises";
import * as fsPromises from "node:fs/promises";
import { createApp } from "../src/app";
import { TEST_JWT, loginAs } from "./helpers";
import { DEFAULT_ENV_FILE, envFileRefs, isEnvFileName, sortEnvFiles } from "../src/constants/env-file";
import {
  EnvFileError, classifyEnvBackup, envBackupName, envNamesWithBackup, listEnvFiles, readEnvFile, readEnvFileBytes, recoverEnvFile, writeEnvFile,
} from "../src/lib/env-files";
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

  test("an existing file is written in place: the same file, so its owner, mode and ACLs stay", async () => {
    const path = join(dir, "shared.env");
    await Bun.write(path, "OLD=1\nLONGER=old content\n");
    await chmod(path, 0o640);
    const before = await stat(path);
    await writeEnvFileAsOwner(dir, "shared.env", "NEW=1\n");
    const after = await stat(path);
    expect(await Bun.file(path).text()).toBe("NEW=1\n");
    expect([after.dev, after.ino]).toEqual([before.dev, before.ino]);
    expect(after.mode & 0o777).toBe(0o640);
    expect([after.uid, after.gid]).toEqual([before.uid, before.gid]);
    expect(await readdir(dir)).toEqual(["shared.env"]);
  });

  test("a file with another hard link is refused, and neither name changes", async () => {
    await Bun.write(outside, "SECRET=outside\n");
    await link(outside, join(dir, "linked.env"));
    await expect(writeEnvFile(dir, "linked.env", "PWNED=1\n")).rejects.toThrow(/other hard links/);
    expect(await Bun.file(outside).text()).toBe("SECRET=outside\n");
  });

  test("a save that fails midway puts the old content back", async () => {
    const path = join(dir, "half.env");
    await Bun.write(path, "OLD=1\n");
    const realTruncate = fileHandleProto.truncate;
    let calls = 0;
    const spy = spyOn(fileHandleProto, "truncate").mockImplementation(async function (this: FileHandle, len?: number) {
      if (calls++ === 0) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      return realTruncate.call(this, len);
    });
    // This process's own folder: the save runs here, where the spy reaches it (see below).
    const worker = spyOn(envWorker, "run");
    try {
      await expect(writeEnvFileAsOwner(dir, "half.env", "NEW=a longer value\n")).rejects.toThrow("ENOSPC");
      expect(worker).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      worker.mockRestore();
    }
    expect(await Bun.file(path).text()).toBe("OLD=1\n");
    expect(await readdir(dir)).toEqual(["half.env"]);
  });

  test("the writer itself does not undo a failed write: the file and its sidecar are left for whoever asked", async () => {
    const path = join(dir, "half.env");
    await Bun.write(path, "OLD=1\n");
    const realTruncate = fileHandleProto.truncate;
    let calls = 0;
    const spy = spyOn(fileHandleProto, "truncate").mockImplementation(async function (this: FileHandle, len?: number) {
      if (calls++ === 0) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      return realTruncate.call(this, len);
    });
    try {
      await expect(writeEnvFile(dir, "half.env", "NEW=a longer value\n")).rejects.toThrow("ENOSPC");
    } finally {
      spy.mockRestore();
    }
    expect(await Bun.file(path).text()).toBe("NEW=a longer value\n");
    expect((await readdir(dir)).sort()).toEqual([envBackupName("half.env"), "half.env"]);
    // Only a state recovery can tell: put back by the next change to it.
    expect(await recoverEnvFile(dir, "half.env", { force: true })).toBe("restored");
    expect(await Bun.file(path).text()).toBe("OLD=1\n");
  });

  test("saves of one file at once are taken one at a time, so it ends as one whole value", async () => {
    const path = join(dir, "busy.env");
    await Bun.write(path, "OLD=1\n");
    const values = Array.from({ length: 12 }, (_, i) => `V${i}=${"x".repeat((i * 37) % 200)}\n`);
    await Promise.all(values.map(v => writeEnvFileAsOwner(dir, "busy.env", v)));
    expect(values).toContain(await Bun.file(path).text());
    // A new file too: one creates it, the rest write it in place after.
    const fresh = join(dir, "fresh.env");
    await Promise.all(values.map(v => writeEnvFileAsOwner(dir, "fresh.env", v)));
    expect(values).toContain(await Bun.file(fresh).text());
  });

  test("a new file that cannot be written is removed again", async () => {
    // The sidecar's own write works; the env file's does not.
    const realWrite = fileHandleProto.write as (...a: Parameters<FileHandle["write"]>) => ReturnType<FileHandle["write"]>;
    const spy = spyOn(fileHandleProto, "write").mockImplementation(async function (this: FileHandle, ...args: Parameters<FileHandle["write"]>) {
      if (Buffer.isBuffer(args[0]) && /^(anpan-env-backup\/|A$)/.test(args[0].toString("latin1"))) return realWrite.apply(this, args);
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    } as FileHandle["write"]);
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
    expect((await readdir(dir)).sort()).toEqual([envBackupName("fresh.env"), "fresh.env"]);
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

/** What an in-place write of `next` over `old` leaves when it stops after `written` bytes. */
function spliced(old: string, next: string, written: number): Buffer {
  const o = Buffer.from(old);
  const n = Buffer.from(next);
  return written <= o.length ? Buffer.concat([n.subarray(0, written), o.subarray(written)]) : n.subarray(0, written);
}

describe("telling what a sidecar's write left (classifyEnvBackup)", () => {
  const pairs: [string, string][] = [
    ["OLD=1\nKEEP=2\n", "NEW=1\n"],                 // shorter: the file is cut to length at the end
    ["OLD=1\n", "NEW=1\nMORE=a longer value\n"],    // longer
    ["AAAA=1\n", "BBBB=2\n"],                       // same length
    ["A=1\nB=2\n", "A=1\nB=3\n"],                   // a shared start: the splice point is not unique
    ["A=1\nB=2\n", "A=1\nB=2\n"],                   // unchanged
    ["", "NEW=1\n"],                                // an empty file to fill
    ["OLD=1\n", ""],                                // emptied
  ];

  test("every state an in-place write passes through is the write's own, and nothing else is", () => {
    for (const [old, next] of pairs) {
      const o = Buffer.from(old);
      const n = Buffer.from(next);
      // Every point it can stop at, "written nothing" and "written all, not yet cut" included.
      for (let written = 0; written <= n.length; written++) {
        const file = spliced(old, next, written);
        const verdict = classifyEnvBackup(file, o, n);
        expect(verdict).toBe(file.equals(n) ? "finished" : "interrupted");
      }
      // The write done: cut to length, whatever it was.
      expect(classifyEnvBackup(n, o, n)).toBe("finished");
      // Not a state of this write: a byte changed anywhere in any of them, or text added or cut.
      for (let written = 0; written <= n.length; written++) {
        const file = spliced(old, next, written);
        if (file.equals(n)) continue;
        for (const edited of [
          Buffer.concat([file, Buffer.from("#")]),
          file.subarray(0, Math.max(0, file.length - 1)),
          ...(file.length > 0 ? [Buffer.concat([Buffer.from([file[0]! ^ 0xff]), file.subarray(1)]), Buffer.concat([file.subarray(0, -1), Buffer.from([file.at(-1)! ^ 0xff])])] : []),
        ]) {
          // A hand edit can happen to be another state of the same write: only claim what is not.
          const another = Array.from({ length: n.length + 1 }, (_, w) => spliced(old, next, w)).some(s => s.equals(edited));
          if (!another) expect(classifyEnvBackup(edited, o, n)).toBe("changed");
        }
      }
    }
  });

  test("a file that is gone, or something else, is changed when there was a file before", () => {
    const old = Buffer.from("OLD=1\n");
    const next = Buffer.from("NEW=1\n");
    expect(classifyEnvBackup(null, old, next)).toBe("changed");
    expect(classifyEnvBackup(Buffer.from("HAND=edited\n"), old, next)).toBe("changed");
    // Another save's content entirely, longer than either.
    expect(classifyEnvBackup(Buffer.from("SOMEONE=else wrote this longer text\n"), old, next)).toBe("changed");
    // The new content with something added: no write leaves that.
    expect(classifyEnvBackup(Buffer.from("NEW=1\nAND=more\n"), old, next)).toBe("changed");
  });

  test("a file the write was creating: nothing, or a start of the new content", () => {
    const next = Buffer.from("NEW=1\nTWO=2\n");
    for (let written = 0; written < next.length; written++) {
      expect(classifyEnvBackup(next.subarray(0, written), null, next)).toBe("interrupted");
    }
    expect(classifyEnvBackup(null, null, next)).toBe("interrupted");
    expect(classifyEnvBackup(next, null, next)).toBe("finished");
    expect(classifyEnvBackup(Buffer.from("OTHER=1\n"), null, next)).toBe("changed");
    expect(classifyEnvBackup(Buffer.concat([next, Buffer.from("x")]), null, next)).toBe("changed");
    // Empty new content: an empty file is finished.
    expect(classifyEnvBackup(Buffer.alloc(0), null, Buffer.alloc(0))).toBe("finished");
  });
});

/** As if removing a sidecar failed, whatever the cause; every other removal is done. */
function failRemovingSidecars() {
  const real = fsPromises.rm;
  return spyOn(fsPromises, "rm").mockImplementation((async (...args: Parameters<typeof real>) => {
    if (String(args[0]).endsWith(".anpan-backup")) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    return real(...args);
  }) as typeof real);
}

describe("the sidecar a write keeps beside the file", () => {
  const backupOf = (name: string) => join(dir, envBackupName(name));

  test("is hidden, never taken for an env file, and left by the writer until someone removes it", async () => {
    expect(envBackupName(".env")).toBe("..env.anpan-backup");
    expect(isEnvFileName(envBackupName("gopeed.env"))).toBe(false);
    await writeEnvFile(dir, "gopeed.env", "A=1\n");
    expect((await listEnvFiles(dir))?.files).toEqual(["gopeed.env"]);
    expect(await modeOf(backupOf("gopeed.env"))).toBe(0o600);
    expect(await envNamesWithBackup(dir)).toEqual(["gopeed.env"]);
    expect(await recoverEnvFile(dir, "gopeed.env", { discard: true })).toBe("discarded");
    expect(await readdir(dir)).toEqual(["gopeed.env"]);
    expect(await envNamesWithBackup(dir)).toEqual([]);
  });

  /** A file's identity as the sidecar spells it: device and inode, 20 digits each. */
  const idOf = async (path: string) => {
    const info = await stat(path, { bigint: true });
    return `${info.dev.toString().padStart(20, "0")}:${info.ino.toString().padStart(20, "0")}`;
  };

  test("holds a header with both lengths and the file's identity, the old bytes, then the new", async () => {
    await Bun.write(join(dir, "fmt.env"), "OLD=1\n");
    await writeEnvFile(dir, "fmt.env", "NEW=22\n");
    expect(await Bun.file(backupOf("fmt.env")).text()).toBe(`anpan-env-backup/2 present 6 7 ${await idOf(join(dir, "fmt.env"))}\nOLD=1\nNEW=22\n`);
    // A file it creates is known only once it exists, and the sidecar is told then.
    await writeEnvFile(dir, "made.env", "X=1\n");
    expect(await Bun.file(backupOf("made.env")).text()).toBe(`anpan-env-backup/2 absent 0 4 ${await idOf(join(dir, "made.env"))}\nX=1\n`);
  });

  test("one left by a save that finished is only removed: the file is not undone", async () => {
    const path = join(dir, "done.env");
    await Bun.write(path, "OLD=1\n");
    await writeEnvFile(dir, "done.env", "NEW=1\n");
    const ino = (await stat(path)).ino;
    expect(await recoverEnvFile(dir, "done.env")).toBe("finished");
    expect(await Bun.file(path).text()).toBe("NEW=1\n");
    expect((await stat(path)).ino).toBe(ino);
    expect(await readdir(dir)).toEqual(["done.env"]);
    expect(await recoverEnvFile(dir, "done.env")).toBe("none");
  });

  test("one left by a save that stopped part way puts the old content back, at every point it can stop", async () => {
    const old = "OLD=1\nKEEP=2\nAND=a longer tail\n";
    const next = "NEW=1\nHALF=written\n";
    for (let written = 0; written <= next.length; written++) {
      const path = join(dir, "half.env");
      await Bun.write(path, old);
      await writeEnvFile(dir, "half.env", next);
      await Bun.write(path, spliced(old, next, written));
      const outcome = await recoverEnvFile(dir, "half.env");
      // The last point is the save done but for being cut to length: it is the new content.
      const finished = written === next.length && next.length >= old.length;
      expect(outcome).toBe(finished ? "finished" : "restored");
      expect(await Bun.file(path).text()).toBe(finished ? next : old);
      expect(await readdir(dir)).toEqual(["half.env"]);
    }
  });

  test("a file written, but not yet cut to length, is put back too", async () => {
    const path = join(dir, "long.env");
    await Bun.write(path, "OLD=1\nKEEP=2\nAND=a longer tail\n");
    await writeEnvFile(dir, "long.env", "NEW=1\n");
    await Bun.write(path, "NEW=1\n" + "OLD=1\nKEEP=2\nAND=a longer tail\n".slice(6));
    expect(await recoverEnvFile(dir, "long.env")).toBe("restored");
    expect(await Bun.file(path).text()).toBe("OLD=1\nKEEP=2\nAND=a longer tail\n");
  });

  test("one whose file was edited by hand since is left alone: the file is kept as it is, the sidecar removed", async () => {
    const path = join(dir, "hand.env");
    await Bun.write(path, "OLD=1\n");
    await writeEnvFile(dir, "hand.env", "NEW=1\n");
    await Bun.write(path, "HAND=edited by someone\n");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await recoverEnvFile(dir, "hand.env")).toBe("changed");
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    expect(await Bun.file(path).text()).toBe("HAND=edited by someone\n");
    expect(await readdir(dir)).toEqual(["hand.env"]);
  });

  test("the file a save was creating: kept when finished, removed when stopped part way, left when something else", async () => {
    const next = "NEW=1\nTWO=2\n";
    // Finished.
    await writeEnvFile(dir, "made.env", next);
    expect(await recoverEnvFile(dir, "made.env")).toBe("finished");
    expect(await Bun.file(join(dir, "made.env")).text()).toBe(next);
    // Stopped after creating it, or part way through filling it.
    for (const written of [0, 4, next.length - 1]) {
      await rm(join(dir, "made.env"), { force: true });
      await writeEnvFile(dir, "made.env", next);
      await Bun.write(join(dir, "made.env"), next.slice(0, written));
      expect(await recoverEnvFile(dir, "made.env")).toBe("removed");
      expect(await readdir(dir)).toEqual([]);
    }
    // Stopped before it was even created.
    await writeEnvFile(dir, "made.env", next);
    await rm(join(dir, "made.env"));
    expect(await recoverEnvFile(dir, "made.env")).toBe("removed");
    expect(await readdir(dir)).toEqual([]);
    // Something else there now.
    await writeEnvFile(dir, "made.env", next);
    await Bun.write(join(dir, "made.env"), "OTHER=1\n");
    expect(await recoverEnvFile(dir, "made.env")).toBe("changed");
    expect(await Bun.file(join(dir, "made.env")).text()).toBe("OTHER=1\n");
    expect(await readdir(dir)).toEqual(["made.env"]);
  });

  test("a link or a folder at the file's name is not a state of its write: left alone, not followed", async () => {
    await writeEnvFile(dir, "l.env", "NEW=1\n");
    await rm(join(dir, "l.env"));
    await symlink(outside, join(dir, "l.env"));
    expect(await recoverEnvFile(dir, "l.env")).toBe("changed");
    expect((await lstat(join(dir, "l.env"))).isSymbolicLink()).toBe(true);
    expect(await Bun.file(outside).text()).toBe("SECRET=outside\n");
  });

  test("force puts the old content back whatever the file holds, or removes what the save created", async () => {
    const path = join(dir, "forced.env");
    await Bun.write(path, "OLD=1\n");
    await writeEnvFile(dir, "forced.env", "NEW=1\n");
    // A finished save, and a hand edit after it: a rollback undoes the deploy regardless.
    await Bun.write(path, "SOMETHING=else\n");
    expect(await recoverEnvFile(dir, "forced.env", { force: true })).toBe("restored");
    expect(await Bun.file(path).text()).toBe("OLD=1\n");
    expect(await readdir(dir)).toEqual(["forced.env"]);

    await writeEnvFile(dir, "created.env", "NEW=1\n");
    expect(await recoverEnvFile(dir, "created.env", { force: true })).toBe("removed");
    expect(await readdir(dir)).toEqual(["forced.env"]);
    expect(await recoverEnvFile(dir, "created.env", { force: true })).toBe("none");
  });

  test("one cut short while it was made is dropped, and the file left alone: it was not touched yet", async () => {
    const path = join(dir, "cut.env");
    await Bun.write(path, "CURRENT=1\n");
    for (const cut of ["anpan-env-backup/2 present 40 6\nOLD=", "anpan-env-backup/2 present 4 6\nOLD=NEW=", "anpan-env-backup/2 present 4", "anpan-env-backup/1 present 9\nOLD=", "anpan-env-backup/1 present"]) {
      await Bun.write(backupOf("cut.env"), cut);
      expect(await recoverEnvFile(dir, "cut.env", { force: true })).toBe("discarded");
      expect(await Bun.file(path).text()).toBe("CURRENT=1\n");
      expect(await readdir(dir)).toEqual(["cut.env"]);
    }
  });

  test("a restoration cut short is finished next time, not taken for a hand edit of the half-restored file", async () => {
    const path = join(dir, "resume.env");
    await Bun.write(path, "OLD=1\n");
    await writeEnvFile(dir, "resume.env", "NEW=a much longer value\n");
    // A forced restoration that writes the old bytes, then is stopped before it cuts the file to length.
    const realTruncate = fileHandleProto.truncate;
    const spy = spyOn(fileHandleProto, "truncate").mockImplementation(async function (this: FileHandle, len?: number) {
      if (len === 6) throw Object.assign(new Error("EIO: killed"), { code: "EIO" });
      return realTruncate.call(this, len);
    });
    try {
      await expect(recoverEnvFile(dir, "resume.env", { force: true })).rejects.toThrow("EIO");
    } finally {
      spy.mockRestore();
    }
    // The old bytes over the tail of the new ones: no state of an ordinary write.
    expect(await Bun.file(path).text()).not.toBe("OLD=1\n");
    expect(await Bun.file(backupOf("resume.env")).text()).toStartWith("anpan-env-backup/2 Present 6 ");
    // Not a hand edit: the next settle finishes it.
    expect(await recoverEnvFile(dir, "resume.env")).toBe("restored");
    expect(await Bun.file(path).text()).toBe("OLD=1\n");
    expect(await readdir(dir)).toEqual(["resume.env"]);
  });

  test("a sidecar its owner cannot write is still read and removed when nothing is to be put back; a restoration it cannot note is refused", async () => {
    // Root writes through any mode; this is for everyone else.
    if (process.getuid?.() === 0) return;
    const path = join(dir, "ro.env");
    const half = spliced("OLD=1\nKEEP=2\n", "NEW=1\nLONGER=value\n", 9).toString();
    /** A save of ro.env whose sidecar its owner may only read. */
    const readOnlySave = async () => {
      await Bun.write(path, "OLD=1\nKEEP=2\n");
      await writeEnvFile(dir, "ro.env", "NEW=1\nLONGER=value\n");
      await chmod(backupOf("ro.env"), 0o400);
    };

    // The old bytes cannot be noted as being put back, so they are not put back: a restoration
    // stopped part way would leave a mixture that reads as a hand edit, and take the only copy.
    await readOnlySave();
    await Bun.write(path, half);
    const sidecar = await Bun.file(backupOf("ro.env")).text();
    await expect(recoverEnvFile(dir, "ro.env")).rejects.toThrow(/cannot be written.*left as they are.*chmod u\+w/s);
    await expect(recoverEnvFile(dir, "ro.env", { force: true })).rejects.toBeInstanceOf(EnvFileError);
    expect(await Bun.file(path).text()).toBe(half);
    expect(await Bun.file(backupOf("ro.env")).text()).toBe(sidecar);
    // Made writable, it goes on.
    await chmod(backupOf("ro.env"), 0o600);
    expect(await recoverEnvFile(dir, "ro.env")).toBe("restored");
    expect(await Bun.file(path).text()).toBe("OLD=1\nKEEP=2\n");

    // Where nothing is to be put back, a sidecar it can only read is still read and removed.
    await readOnlySave();                                               // the save finished
    expect(await recoverEnvFile(dir, "ro.env")).toBe("finished");
    await readOnlySave();
    expect(await recoverEnvFile(dir, "ro.env", { discard: true })).toBe("discarded");
    await readOnlySave();
    await Bun.write(path, "OLD=1\nKEEP=2\n");                          // the file is as it was already
    expect(await recoverEnvFile(dir, "ro.env", { force: true })).toBe("restored");
    expect(await Bun.file(path).text()).toBe("OLD=1\nKEEP=2\n");
    expect(await readdir(dir)).toEqual(["ro.env"]);
  });

  test("a restoration that is done is noted as done: a sidecar that stays does not put the old bytes over a later edit", async () => {
    const path = join(dir, "kept.env");
    await Bun.write(path, "OLD=1\n");
    await writeEnvFile(dir, "kept.env", "NEW=a much longer value\n");
    // The restoration completes; removing the sidecar then fails. It is done with, so that is
    // logged, not thrown.
    const spy = failRemovingSidecars();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await recoverEnvFile(dir, "kept.env", { force: true })).toBe("restored");
      expect(String(warn.mock.calls.at(-1)?.[0])).toContain("could not be removed");
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
    expect(await Bun.file(path).text()).toBe("OLD=1\n");
    // Marked done: the first letter of the kind word is the done mark.
    expect(await Bun.file(backupOf("kept.env")).text()).toStartWith("anpan-env-backup/2 -resent 6 ");
    // The file is edited by hand, even into what an interrupted write would leave. The next
    // settle, and a forced recovery, only remove the sidecar, and keep the edit.
    const lookalike = spliced("OLD=1\n", "NEW=a much longer value\n", 4).toString();
    await Bun.write(path, lookalike);
    expect(await recoverEnvFile(dir, "kept.env", { force: true })).toBe("discarded");
    expect(await Bun.file(path).text()).toBe(lookalike);
    expect(await readdir(dir)).toEqual(["kept.env"]);

    // The same for a file the save created, and that the restoration removed.
    await writeEnvFile(dir, "born.env", "NEW=1\nTWO=2\n");
    const again = failRemovingSidecars();
    const warn2 = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await recoverEnvFile(dir, "born.env", { force: true })).toBe("removed");
    } finally {
      again.mockRestore();
      warn2.mockRestore();
    }
    expect(await readdir(dir)).not.toContain("born.env");
    await Bun.write(join(dir, "born.env"), "NEW");
    expect(await recoverEnvFile(dir, "born.env")).toBe("discarded");
    expect(await Bun.file(join(dir, "born.env")).text()).toBe("NEW");
  });

  test("a sidecar left by an acknowledged save is marked done: a later edit that looks like an interrupted write is kept", async () => {
    const path = join(dir, "ack.env");
    const old = "OLD=1\nKEEP=2\nAND=a longer tail\n";
    const next = "NEW=1\nHALF=written\n";
    await Bun.write(path, old);
    await writeEnvFile(dir, "ack.env", next);
    // Acknowledged: done with (discard), but the removal fails.
    const spy = failRemovingSidecars();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await recoverEnvFile(dir, "ack.env", { discard: true })).toBe("discarded");
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
    expect(await Bun.file(backupOf("ack.env")).text()).toStartWith("anpan-env-backup/2 -resent ");
    // An edit made since that is, byte for byte, what a write of `next` stopped part way leaves.
    const edit = spliced(old, next, 9);
    await Bun.write(path, edit);
    expect(await recoverEnvFile(dir, "ack.env")).toBe("discarded");
    expect(await Bun.file(path).text()).toBe(edit.toString());
    expect(await readdir(dir)).toEqual(["ack.env"]);
  });

  test("a sidecar that could be neither marked done nor removed is an error: it may still act", async () => {
    await writeEnvFile(dir, "both.env", "A=1\n");
    const rmSpy = failRemovingSidecars();
    const realWrite = fileHandleProto.write as (...a: unknown[]) => Promise<{ bytesWritten: number }>;
    const writeSpy = spyOn(fileHandleProto, "write").mockImplementation((async function (this: FileHandle, ...args: unknown[]) {
      if (args[2] === 1) throw Object.assign(new Error("EROFS: read-only file system"), { code: "EROFS" });
      return realWrite.apply(this, args);
    }) as unknown as FileHandle["write"]);
    try {
      await expect(recoverEnvFile(dir, "both.env", { discard: true })).rejects.toThrow(/could neither be marked as done.*EROFS.*nor removed.*EIO/);
    } finally {
      rmSpy.mockRestore();
      writeSpy.mockRestore();
    }
    expect(await Bun.file(backupOf("both.env")).text()).toStartWith("anpan-env-backup/2 absent ");
  });

  test("a restoration resumed writes its note again before it touches the file, and is refused if it cannot", async () => {
    const path = join(dir, "retry.env");
    await Bun.write(path, "OLD=1\n");
    await writeEnvFile(dir, "retry.env", "NEW=a much longer value\n");
    // Already noted as begun, by an attempt whose sync may not have reached the disk.
    const sidecar = await open(backupOf("retry.env"), "r+");
    await sidecar.write("P", "anpan-env-backup/2 ".length, "latin1");
    await sidecar.close();
    const realWrite = fileHandleProto.write as (...a: unknown[]) => Promise<{ bytesWritten: number }>;
    const notes: string[] = [];
    const spy = spyOn(fileHandleProto, "write").mockImplementation((async function (this: FileHandle, ...args: unknown[]) {
      if (args[2] === 1 && args[3] === "anpan-env-backup/2 ".length) notes.push((args[0] as Buffer).toString("latin1"));
      return realWrite.apply(this, args);
    }) as unknown as FileHandle["write"]);
    try {
      expect(await recoverEnvFile(dir, "retry.env")).toBe("restored");
    } finally {
      spy.mockRestore();
    }
    // Written again ("P"), then marked done ("-").
    expect(notes).toEqual(["P", "-"]);
    expect(await Bun.file(path).text()).toBe("OLD=1\n");

    // One its owner may only read is refused, as a first attempt would be. (Root writes through any mode.)
    if (process.getuid?.() === 0) return;
    await writeEnvFile(dir, "retry.env", "NEW=a much longer value\n");
    const again = await open(backupOf("retry.env"), "r+");
    await again.write("P", "anpan-env-backup/2 ".length, "latin1");
    await again.close();
    await chmod(backupOf("retry.env"), 0o400);
    await expect(recoverEnvFile(dir, "retry.env")).rejects.toThrow(/cannot be written.*chmod u\+w/s);
    expect(await Bun.file(path).text()).toBe("NEW=a much longer value\n");
    await chmod(backupOf("retry.env"), 0o600);
  });

  test("a restoration that fails part way is not noted as done", async () => {
    const path = join(dir, "again.env");
    await Bun.write(path, "OLD=1\n");
    await writeEnvFile(dir, "again.env", "NEW=a much longer value\n");
    const realTruncate = fileHandleProto.truncate;
    const spy = spyOn(fileHandleProto, "truncate").mockImplementation(async function (this: FileHandle, len?: number) {
      if (len === 6) throw Object.assign(new Error("EIO: killed"), { code: "EIO" });
      return realTruncate.call(this, len);
    });
    try {
      await expect(recoverEnvFile(dir, "again.env", { force: true })).rejects.toThrow("EIO");
    } finally {
      spy.mockRestore();
    }
    // Not done, so still marked (not cleared on the way out).
    expect(await Bun.file(backupOf("again.env")).text()).toStartWith("anpan-env-backup/2 Present 6 ");
  });

  test("a created file whose removal was begun is removed by the next settle, whatever it holds", async () => {
    await writeEnvFile(dir, "gone.env", "NEW=1\n");
    await Bun.write(backupOf("gone.env"), "anpan-env-backup/2 Absent 0 6\nNEW=1\n");
    await Bun.write(join(dir, "gone.env"), "NEW");
    expect(await recoverEnvFile(dir, "gone.env")).toBe("removed");
    expect(await readdir(dir)).toEqual([]);
  });

  test("a first-version sidecar is read for the old bytes and put back, then removed", async () => {
    const path = join(dir, "v1.env");
    await Bun.write(path, "OED\nrest of a partly written file");
    await Bun.write(backupOf("v1.env"), "anpan-env-backup/1 present 4\nOLD\n");
    expect(await recoverEnvFile(dir, "v1.env")).toBe("restored");
    expect(await Bun.file(path).text()).toBe("OLD\n");
    expect(await readdir(dir)).toEqual(["v1.env"]);
    // One that recorded a file that did not exist.
    await Bun.write(backupOf("v1.env"), "anpan-env-backup/1 absent 0\n");
    expect(await recoverEnvFile(dir, "v1.env")).toBe("removed");
    expect(await readdir(dir)).toEqual([]);
  });

  describe("only the file the save changed is put back", () => {
    const OLD = "OLD=1\nKEEP=2\nAND=a longer tail\n";
    const NEXT = "NEW=1\nHALF=written\n";

    /** Another file takes the name, as an editor does when it saves by renaming a new file over it. */
    async function replaceWith(name: string, content: string | Buffer) {
      await Bun.write(join(dir, "replacement.tmp"), content);
      await rename(join(dir, "replacement.tmp"), join(dir, name));
    }

    test("a file that took the name since is left alone by a settle, even when it looks like what the save left", async () => {
      await Bun.write(join(dir, "swap.env"), OLD);
      await writeEnvFile(dir, "swap.env", NEXT);
      // Exactly what an interrupted save leaves, but in another file.
      const lookalike = spliced(OLD, NEXT, 9);
      await replaceWith("swap.env", lookalike);
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(await recoverEnvFile(dir, "swap.env")).toBe("changed");
        expect(warn).toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
      expect(await Bun.file(join(dir, "swap.env")).text()).toBe(lookalike.toString());
      expect(await readdir(dir)).toEqual(["swap.env"]);
    });

    test("a forced recovery refuses it, and keeps the sidecar; a settle then drops it", async () => {
      await Bun.write(join(dir, "swap.env"), OLD);
      await writeEnvFile(dir, "swap.env", NEXT);
      await replaceWith("swap.env", "STRANGER=secret\n");
      await expect(recoverEnvFile(dir, "swap.env", { force: true })).rejects.toThrow(/not the file the save changed/);
      expect(await Bun.file(join(dir, "swap.env")).text()).toBe("STRANGER=secret\n");
      expect(await readdir(dir)).toContain(envBackupName("swap.env"));
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(await recoverEnvFile(dir, "swap.env")).toBe("changed");
      } finally {
        warn.mockRestore();
      }
      expect(await Bun.file(join(dir, "swap.env")).text()).toBe("STRANGER=secret\n");
      expect(await readdir(dir)).toEqual(["swap.env"]);
    });

    test("a restoration begun on the file is not finished on another that took its name", async () => {
      await Bun.write(join(dir, "swap.env"), OLD);
      await writeEnvFile(dir, "swap.env", NEXT);
      // As a restoration stopped part way leaves its sidecar: the kind word capitalised.
      const handle = await open(backupOf("swap.env"), "r+");
      await handle.write("P", "anpan-env-backup/2 ".length, "latin1");
      await handle.close();
      expect(await Bun.file(backupOf("swap.env")).text()).toStartWith("anpan-env-backup/2 Present ");
      await replaceWith("swap.env", "STRANGER=secret\n");
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(await recoverEnvFile(dir, "swap.env")).toBe("changed");
      } finally {
        warn.mockRestore();
      }
      expect(await Bun.file(join(dir, "swap.env")).text()).toBe("STRANGER=secret\n");
      expect(await readdir(dir)).toEqual(["swap.env"]);
    });

    test("a file the save created is known once it exists, and one that took its name is not removed", async () => {
      await writeEnvFile(dir, "made.env", "NEW=1\nTWO=2\n");
      const header = (await Bun.file(backupOf("made.env")).text()).split("\n")[0]!;
      expect(header).toMatch(/^anpan-env-backup\/2 absent 0 12 \d{20}:\d{20}$/);
      expect(header).not.toContain("00000000000000000000:");
      // Empty: what a creation stopped at the start leaves, so a settle would remove it.
      await replaceWith("made.env", "");
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        await expect(recoverEnvFile(dir, "made.env", { force: true })).rejects.toThrow(/not the file the save changed/);
        expect(await recoverEnvFile(dir, "made.env")).toBe("changed");
      } finally {
        warn.mockRestore();
      }
      expect(await readdir(dir)).toEqual(["made.env"]);
    });

    test("a link or a special file at the name is never removed nor written into, forced or not", async () => {
      // A file the save created, whose name is now a link: a removal would take the link.
      await writeEnvFile(dir, "made.env", "NEW=1\n");
      await rm(join(dir, "made.env"));
      await symlink(outside, join(dir, "made.env"));
      await expect(recoverEnvFile(dir, "made.env", { force: true })).rejects.toThrow(/not the file the save changed.*not a regular file/);
      expect((await lstat(join(dir, "made.env"))).isSymbolicLink()).toBe(true);
      // A restoration marked as begun, resumed by a settle: the link is left, the sidecar goes.
      const handle = await open(backupOf("made.env"), "r+");
      await handle.write("A", "anpan-env-backup/2 ".length, "latin1");
      await handle.close();
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(await recoverEnvFile(dir, "made.env")).toBe("changed");
      } finally {
        warn.mockRestore();
      }
      expect((await lstat(join(dir, "made.env"))).isSymbolicLink()).toBe(true);
      expect(await readdir(dir)).toEqual(["made.env"]);
      // A FIFO, where the system has mkfifo.
      const mkfifo = Bun.which("mkfifo");
      if (!mkfifo) return;
      await rm(join(dir, "made.env"));
      await writeEnvFile(dir, "made.env", "NEW=1\n");
      await rm(join(dir, "made.env"));
      expect(Bun.spawnSync([mkfifo, join(dir, "made.env")]).exitCode).toBe(0);
      await expect(recoverEnvFile(dir, "made.env", { force: true })).rejects.toThrow(/not the file the save changed/);
      expect((await lstat(join(dir, "made.env"))).isFIFO()).toBe(true);
      expect(await Bun.file(outside).text()).toBe("SECRET=outside\n");
    });

    test("a file made again by a restoration is named in the sidecar, so a restoration stopped while filling it is finished", async () => {
      const path = join(dir, "again.env");
      await Bun.write(path, OLD);
      await writeEnvFile(dir, "again.env", NEXT);
      // Gone from the folder, but kept elsewhere so that the file made again cannot be given
      // its inode number.
      const moved = join(dir, "..", "envf-moved-away.tmp");
      await rename(path, moved);
      // The restoration makes the file again and is killed while it fills it: part of the old
      // bytes are written, and nothing cleans up after it.
      const realWrite = fileHandleProto.write as (...a: unknown[]) => Promise<{ bytesWritten: number }>;
      const writeSpy = spyOn(fileHandleProto, "write").mockImplementation((async function (this: FileHandle, ...args: unknown[]) {
        if (args[2] === OLD.length) {
          await realWrite.call(this, args[0], 0, 5, 0);
          throw Object.assign(new Error("EIO: killed"), { code: "EIO" });
        }
        return realWrite.apply(this, args);
      }) as unknown as FileHandle["write"]);
      const realRm = fsPromises.rm;
      const rmSpy = spyOn(fsPromises, "rm").mockImplementation((async (...args: Parameters<typeof realRm>) => {
        if (String(args[0]) === path) throw Object.assign(new Error("EIO: killed"), { code: "EIO" });
        return realRm(...args);
      }) as typeof realRm);
      try {
        await expect(recoverEnvFile(dir, "again.env", { force: true })).rejects.toThrow("EIO");
      } finally {
        writeSpy.mockRestore();
        rmSpy.mockRestore();
      }
      expect(await Bun.file(path).text()).toBe(OLD.slice(0, 5));
      // The sidecar names the file made again, not the one that is gone.
      expect((await Bun.file(backupOf("again.env")).text()).split("\n")[0]).toEndWith(` ${await idOf(path)}`);
      // So the next settle finishes the restoration, rather than taking the file for another's.
      expect(await recoverEnvFile(dir, "again.env")).toBe("restored");
      expect(await Bun.file(path).text()).toBe(OLD);
      expect(await readdir(dir)).toEqual(["again.env"]);
      await rm(moved, { force: true });
    });

    test("a restoration that cannot make the file again keeps the identity it had: a file made there by hand is not filled with the old bytes", async () => {
      const path = join(dir, "again.env");
      await Bun.write(path, OLD);
      await writeEnvFile(dir, "again.env", NEXT);
      const before = (await Bun.file(backupOf("again.env")).text()).split("\n")[0]!;
      // Gone from the folder, but kept elsewhere so that a file made later cannot reuse its inode.
      const moved = join(dir, "..", "envf-moved-away-2.tmp");
      await rename(path, moved);
      // The file cannot be made again (a full disk, say).
      const realOpen = fsPromises.open;
      const openSpy = spyOn(fsPromises, "open").mockImplementation((async (...args: Parameters<typeof realOpen>) => {
        if (String(args[0]) === path && typeof args[1] === "number" && (args[1] & constants.O_CREAT)) {
          throw Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" });
        }
        return realOpen(...args);
      }) as typeof realOpen);
      try {
        await expect(recoverEnvFile(dir, "again.env", { force: true })).rejects.toThrow("ENOSPC");
      } finally {
        openSpy.mockRestore();
      }
      // Still the identity of the file the save changed, not "not known".
      expect((await Bun.file(backupOf("again.env")).text()).split("\n")[0]!.split(" ").at(-1)).toBe(before.split(" ").at(-1));
      // Someone makes the file by hand before the next try: it is theirs, and kept as it is.
      await Bun.write(path, "MINE=by hand\n");
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(await recoverEnvFile(dir, "again.env")).toBe("changed");
      } finally {
        warn.mockRestore();
      }
      expect(await Bun.file(path).text()).toBe("MINE=by hand\n");
      expect(await readdir(dir)).toEqual(["again.env"]);
      await rm(moved, { force: true });
    });

    test("a name that is empty now, or holds no file, is still put back: only another file is refused", async () => {
      await Bun.write(join(dir, "gone.env"), OLD);
      await writeEnvFile(dir, "gone.env", NEXT);
      await rm(join(dir, "gone.env"));
      expect(await recoverEnvFile(dir, "gone.env", { force: true })).toBe("restored");
      expect(await Bun.file(join(dir, "gone.env")).text()).toBe(OLD);
    });

    test("a sidecar without the file's identity (the first builds of this version), or with it unknown, is judged by the file as before", async () => {
      await Bun.write(join(dir, "plain.env"), spliced(OLD, NEXT, 9));
      await Bun.write(backupOf("plain.env"), `anpan-env-backup/2 present ${OLD.length} ${NEXT.length}\n${OLD}${NEXT}`);
      expect(await recoverEnvFile(dir, "plain.env")).toBe("restored");
      expect(await Bun.file(join(dir, "plain.env")).text()).toBe(OLD);
      const unknown = "0".repeat(20) + ":" + "0".repeat(20);
      await Bun.write(join(dir, "plain.env"), spliced(OLD, NEXT, 9));
      await Bun.write(backupOf("plain.env"), `anpan-env-backup/2 present ${OLD.length} ${NEXT.length} ${unknown}\n${OLD}${NEXT}`);
      expect(await recoverEnvFile(dir, "plain.env")).toBe("restored");
      expect(await Bun.file(join(dir, "plain.env")).text()).toBe(OLD);
      // A field that is not an identity is not a sidecar.
      await Bun.write(backupOf("plain.env"), `anpan-env-backup/2 present ${OLD.length} ${NEXT.length} nonsense\n${OLD}${NEXT}`);
      expect(await recoverEnvFile(dir, "plain.env", { force: true })).toBe("discarded");
      expect(await Bun.file(join(dir, "plain.env")).text()).toBe(OLD);
    });
  });

  test("a write finds a stale sidecar and settles it first: it never builds on a half-written file", async () => {
    const path = join(dir, "stale.env");
    await Bun.write(path, "OLD=1\n");
    await writeEnvFile(dir, "stale.env", "HALF=a longer value\n");
    await Bun.write(path, spliced("OLD=1\n", "HALF=a longer value\n", 7));
    await writeEnvFile(dir, "stale.env", "NEXT=1\n");
    expect(await Bun.file(path).text()).toBe("NEXT=1\n");
    // Its sidecar was made from the content put back, not from the half-written file.
    expect(await Bun.file(backupOf("stale.env")).text()).toBe(`anpan-env-backup/2 present 6 7 ${await idOf(path)}\nOLD=1\nNEXT=1\n`);
  });

  test("anything at its name that a write did not make is refused, never followed, and nothing written", async () => {
    const path = join(dir, "x.env");
    await Bun.write(path, "CURRENT=1\n");
    await Bun.write(outside, "anpan-env-backup/2 present 7 0\nPWNED=1");
    // A link to a file elsewhere: not followed, so its content never reaches the env file.
    await symlink(outside, backupOf("x.env"));
    await expect(recoverEnvFile(dir, "x.env")).rejects.toThrow(/not a backup anpan-os made/);
    await expect(writeEnvFile(dir, "x.env", "NEW=1\n")).rejects.toBeInstanceOf(EnvFileError);
    // A second hard link to it: refused too.
    await rm(backupOf("x.env"));
    await link(outside, backupOf("x.env"));
    await expect(recoverEnvFile(dir, "x.env")).rejects.toThrow(/not a backup anpan-os made/);
    // A folder.
    await rm(backupOf("x.env"));
    await mkdir(backupOf("x.env"));
    await expect(recoverEnvFile(dir, "x.env")).rejects.toThrow(/not a backup anpan-os made/);
    expect(await Bun.file(path).text()).toBe("CURRENT=1\n");
    expect(await Bun.file(outside).text()).toBe("anpan-env-backup/2 present 7 0\nPWNED=1");
  });

  test("a sidecar someone else's (another uid) is refused", async () => {
    const path = join(dir, "y.env");
    await Bun.write(path, "CURRENT=1\n");
    await writeEnvFile(dir, "y.env", "NEW=1\n");
    const real = fileHandleProto.stat as (this: FileHandle) => Promise<Stats>;
    const spy = spyOn(fileHandleProto, "stat").mockImplementation(async function (this: FileHandle) {
      const s = await real.call(this);
      return Object.assign(s, { uid: s.uid + 1 });
    } as FileHandle["stat"]);
    try {
      await expect(recoverEnvFile(dir, "y.env")).rejects.toThrow(/not a backup anpan-os made/);
    } finally {
      spy.mockRestore();
    }
    expect(await Bun.file(path).text()).toBe("NEW=1\n");
  });

  test("a sidecar that cannot be removed is not reported gone: it is marked done first, and the failure logged", async () => {
    await writeEnvFile(dir, "stuck.env", "A=1\n");
    // The first stat is the checks on the sidecar; the next is the removal's look at it.
    const real = fileHandleProto.stat as (this: FileHandle) => Promise<Stats>;
    let calls = 0;
    const spy = spyOn(fileHandleProto, "stat").mockImplementation(async function (this: FileHandle) {
      if (calls++ >= 1) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      return real.call(this);
    } as FileHandle["stat"]);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await recoverEnvFile(dir, "stuck.env", { discard: true })).toBe("discarded");
      expect(String(warn.mock.calls.at(-1)?.[0])).toMatch(/could not be removed \(EIO/);
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
    // Still there, and marked so that nothing acts on it; the next look removes it.
    expect(await Bun.file(backupOf("stuck.env")).text()).toStartWith("anpan-env-backup/2 -bsent ");
    expect(await recoverEnvFile(dir, "stuck.env")).toBe("discarded");
    expect(await readdir(dir)).toEqual(["stuck.env"]);
  });

  test("a failure to look at the name (anything but its absence) is not taken for its absence", async () => {
    await writeEnvFile(dir, "stuck2.env", "A=1\n");
    const fsPromises = await import("node:fs/promises");
    const realLstat = fsPromises.lstat;
    let calls = 0;
    const spy = spyOn(fsPromises, "lstat").mockImplementation((async (...args: Parameters<typeof realLstat>) => {
      if (String(args[0]).endsWith(".anpan-backup") && calls++ === 0) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      return realLstat(...args);
    }) as typeof realLstat);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await recoverEnvFile(dir, "stuck2.env", { discard: true });
      expect(String(warn.mock.calls.at(-1)?.[0])).toMatch(/could not be removed \(EIO/);
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
    expect(await readdir(dir)).toContain(envBackupName("stuck2.env"));
  });

  test("the sidecars in a folder are found by their names, a created file that is gone included", async () => {
    await writeEnvFile(dir, ".env", "A=1\n");
    await writeEnvFile(dir, "b.env", "A=1\n");
    await rm(join(dir, "b.env"));
    await Bun.write(join(dir, ".x.anpan-backup"), "not an env file's");   // no env file of that name
    await Bun.write(join(dir, "plain.txt"), "x");
    expect(await envNamesWithBackup(dir)).toEqual([".env", "b.env"]);
    expect(await envNamesWithBackup(join(dir, "nowhere"))).toEqual([]);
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

  describe("a file an interrupted save left half-written", () => {
    const OLD = "OLD=1\nKEEP=2\nAND=a longer tail\n";
    const NEXT = "NEW=1\nHALF=written\n";
    async function interrupt(name: string) {
      await Bun.write(join(dir, name), OLD);
      await writeEnvFile(dir, name, NEXT);
      await Bun.write(join(dir, name), spliced(OLD, NEXT, 7));
    }

    test("is put back before GET shows it", async () => {
      await interrupt(".env");
      await interrupt("gopeed.env");
      expect((await call("GET", `${base}/envfile`)).body).toEqual({ content: OLD });
      expect((await call("GET", `${base}/envfiles/gopeed.env`)).body).toEqual({ content: OLD });
      expect((await readdir(dir)).sort()).toEqual([".env", "gopeed.env"]);
    });

    test("and the listing never offers a file that a save was only part way into creating", async () => {
      await writeEnvFile(dir, "made.env", NEXT);
      await Bun.write(join(dir, "made.env"), NEXT.slice(0, 5));
      const res = await call("GET", `${base}/envfiles`);
      expect(res.body.files).toEqual([]);
      expect(await readdir(dir)).toEqual([]);
    });

    test("is left as it is while a job holds the stack: the job's own sidecars are not for the editor to judge", async () => {
      await interrupt(".env");
      let release!: () => void;
      const gate = new Promise<void>(r => { release = r; });
      const job = jobs.start({ kind: "redeploy", title: `Redeploy ${STACK}`, stack: STACK }, () => gate);
      if (!job.ok) throw new Error("not started");
      try {
        expect((await call("GET", `${base}/envfile`)).body).toEqual({ content: spliced(OLD, NEXT, 7).toString() });
        expect(await readdir(dir)).toContain(envBackupName(".env"));
      } finally {
        release();
      }
    });

    test("a sidecar that cannot be settled does not hide the file: it is shown as it is, and a write refuses", async () => {
      await interrupt(".env");
      await rm(join(dir, envBackupName(".env")));
      await symlink(outside, join(dir, envBackupName(".env")));
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect((await call("GET", `${base}/envfile`)).status).toBe(200);
        expect(warn).toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
      const put = await call("PUT", `${base}/envfile`, { content: "X=1\n" });
      expect(put.status).toBe(422);
      expect(put.body.error).toMatch(/not a backup anpan-os made/);
    });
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

  test("a PUT that fails part way never undoes a PUT that succeeded while it waited", async () => {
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

  test("a redeploy whose env write fails midway still puts that file back as it was", async () => {
    await Bun.write(join(dir, "docker-compose.yml"), "services:\n  web:\n    image: nginx\n");
    await Bun.write(join(dir, "oidc.env"), "OLD=1\n");
    // The write lands, then fails, and so does the save's own attempt to put it back: what a
    // worker killed midway leaves. Later truncates (the rollback's) work.
    const realTruncate = fileHandleProto.truncate;
    let calls = 0;
    const spies = [
      spyOn(fileHandleProto, "truncate").mockImplementation(async function (this: FileHandle, len?: number) {
        if (calls++ < 2) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
        return realTruncate.call(this, len);
      }),
      spyOn(commands, "isAvailable").mockResolvedValue(true),
      spyOn(processRunner, "capture").mockResolvedValue({ code: 1, stdout: "", stderr: "rejected" }),
    ];
    try {
      const deploy = await call("PUT", `${base}/file`, {
        content: "services:\n  web:\n    image: nginx\n", envFiles: { "oidc.env": "DEPLOY=a much longer value\n" },
      });
      expect(deploy.status).toBe(202);
      const id = (deploy.body.job as { id: string }).id;
      for (let i = 0; i < 400 && jobs.get(id)?.job.status === "running"; i++) await Bun.sleep(5);
      expect(jobs.get(id)?.job.status).toBe("failed");
      expect(calls).toBeGreaterThan(2);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(await Bun.file(join(dir, "oidc.env")).text()).toBe("OLD=1\n");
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
