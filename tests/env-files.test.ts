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
import { chown, link, lstat, mkdir, open, readdir, rm, stat, symlink, chmod, type FileHandle } from "node:fs/promises";
import { createApp } from "../src/app";
import { TEST_JWT, loginAs } from "./helpers";
import { DEFAULT_ENV_FILE, envFileRefs, isEnvFileName, sortEnvFiles } from "../src/constants/env-file";
import { EnvFileError, envBackupName, listEnvFiles, readEnvFile, readEnvFileBytes, recoverEnvFile, writeEnvFile } from "../src/lib/env-files";
import { writeEnvFileAsOwner } from "../src/lib/file-worker/as-owner";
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
    await writeEnvFile(dir, ".env", "A=1\n");
    await writeEnvFile(dir, ".env", "A=2\n");
    expect(await readdir(dir)).toEqual([".env"]);
  });

  test("an existing file is written in place: the same file, so its owner, mode and ACLs stay", async () => {
    const path = join(dir, "shared.env");
    await Bun.write(path, "OLD=1\nLONGER=old content\n");
    await chmod(path, 0o640);
    const before = await stat(path);
    await writeEnvFile(dir, "shared.env", "NEW=1\n");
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

  test("a write that fails midway puts the old content back", async () => {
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
    expect(await Bun.file(path).text()).toBe("OLD=1\n");
    expect(await readdir(dir)).toEqual(["half.env"]);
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
    const spy = spyOn(fileHandleProto, "write").mockImplementation(async function () {
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    } as FileHandle["write"]);
    try {
      await expect(writeEnvFile(dir, "fresh.env", "A=1\n")).rejects.toThrow("ENOSPC");
    } finally {
      spy.mockRestore();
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

describe("the backup a write keeps beside the file", () => {
  const backupOf = (name: string) => join(dir, envBackupName(name));

  test("is hidden, never taken for an env file, and gone once the write is done", async () => {
    expect(envBackupName(".env")).toBe("..env.anpan-backup");
    expect(isEnvFileName(envBackupName("gopeed.env"))).toBe(false);
    await writeEnvFile(dir, "gopeed.env", "A=1\n", { keepBackup: true });
    expect((await listEnvFiles(dir))?.files).toEqual(["gopeed.env"]);
    expect(await modeOf(backupOf("gopeed.env"))).toBe(0o600);
    expect(await recoverEnvFile(dir, "gopeed.env", { discard: true })).toBe("discarded");
    expect(await readdir(dir)).toEqual(["gopeed.env"]);
  });

  test("a write that could not put the old content back itself leaves the backup, and recovery uses it", async () => {
    const path = join(dir, "half.env");
    await Bun.write(path, "OLD=1\n");
    // The write lands, then fails, and so does its own attempt to undo itself.
    const realTruncate = fileHandleProto.truncate;
    let calls = 0;
    const spy = spyOn(fileHandleProto, "truncate").mockImplementation(async function (this: FileHandle, len?: number) {
      if (calls++ < 2) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      return realTruncate.call(this, len);
    });
    try {
      await expect(writeEnvFile(dir, "half.env", "NEW=a longer value\n")).rejects.toThrow("EIO");
      expect(await Bun.file(path).text()).not.toBe("OLD=1\n");
      expect(await recoverEnvFile(dir, "half.env")).toBe("restored");
    } finally {
      spy.mockRestore();
    }
    expect(await Bun.file(path).text()).toBe("OLD=1\n");
    expect(await readdir(dir)).toEqual(["half.env"]);
    expect(await recoverEnvFile(dir, "half.env")).toBe("none");
  });

  test("one left by a write that was never acknowledged is put back before the next write", async () => {
    const path = join(dir, "stale.env");
    await Bun.write(path, "OLD=1\n");
    await writeEnvFile(dir, "stale.env", "HALF", { keepBackup: true });
    await writeEnvFile(dir, "stale.env", "NEXT=1\n", { keepBackup: true });
    expect(await Bun.file(path).text()).toBe("NEXT=1\n");
    // Its backup was made from the content put back, not from the unacknowledged write.
    await recoverEnvFile(dir, "stale.env");
    expect(await Bun.file(path).text()).toBe("OLD=1\n");
  });

  test("one recording that there was no file removes the file", async () => {
    await writeEnvFile(dir, "made.env", "NEW=1\n", { keepBackup: true });
    expect(await recoverEnvFile(dir, "made.env")).toBe("removed");
    expect(await readdir(dir)).toEqual([]);
  });

  test("one cut short while it was made is dropped, and the file left alone: it was not touched yet", async () => {
    const path = join(dir, "cut.env");
    await Bun.write(path, "CURRENT=1\n");
    await Bun.write(backupOf("cut.env"), "anpan-env-backup/1 present 40\nOLD=");
    expect(await recoverEnvFile(dir, "cut.env")).toBe("discarded");
    expect(await Bun.file(path).text()).toBe("CURRENT=1\n");
    expect(await readdir(dir)).toEqual(["cut.env"]);
  });

  test("anything at its name that a write did not make is refused, never followed, and nothing written", async () => {
    const path = join(dir, "x.env");
    await Bun.write(path, "CURRENT=1\n");
    await Bun.write(outside, "anpan-env-backup/1 present 7\nPWNED=1");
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
    expect(await Bun.file(outside).text()).toBe("anpan-env-backup/1 present 7\nPWNED=1");
  });

  test("a backup someone else's (another uid) is refused", async () => {
    const path = join(dir, "y.env");
    await Bun.write(path, "CURRENT=1\n");
    await writeEnvFile(dir, "y.env", "NEW=1\n", { keepBackup: true });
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
    // The write lands, then fails, and so does its own attempt to undo itself: what a worker
    // killed midway leaves. Later truncates (the rollback's) work.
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
