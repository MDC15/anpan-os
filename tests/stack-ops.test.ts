/**
 * Install, redeploy, update-all and migrate as jobs, with Docker replaced by fakes.
 *
 * The order is the point of most of these. Everything an install needs (compose file,
 * .env, the stack's row) must exist before `docker compose up`, and a check that fails must
 * leave things as they were.
 */
import { test, expect, describe, afterEach, afterAll, beforeEach, spyOn } from "bun:test";
import { join } from "node:path";
import { rename, rm, stat, readdir } from "node:fs/promises";
import { JobManager, processRunner, type JobContext, type JobSummary } from "../src/lib/jobs";
import { runDeploy, checkInstall, checkRedeploy, runUpdate, runUpdateAll, runMigrate, runRepair, stackDir, ownerFor, ownerFromShell, type DeployRequest } from "../src/lib/stack-ops";
import * as fsPromises from "node:fs/promises";
import { chmod, mkdir, symlink, writeFile, type FileHandle } from "node:fs/promises";
import type { Stats } from "node:fs";
import * as composeSource from "../src/lib/compose-source";
import * as envFiles from "../src/lib/env-files";
import { StackStore } from "../src/stores/stack-store";
import { UpdateCheckStore } from "../src/stores/update-check-store";
import { DockerClient } from "../src/lib/docker";
import { ports as portProvider } from "../src/lib/providers/ports";
import { config } from "../src/config";
import { envWorker } from "../src/lib/file-worker/as-owner";
import { WorkerRefusalError, fileWorkerPolicy } from "../src/lib/file-worker/client";
import type { WorkerRequest } from "../src/lib/file-worker/protocol";

const spies: Array<{ mockRestore: () => void }> = [];
afterEach(() => { while (spies.length) spies.pop()!.mockRestore(); });

// The stack folders these tests write live in the test runtime directory, which persists.
afterAll(async () => {
  for (const name of ["ops-install", "ops-redeploy", "ops-u1", "ops-u2", "ops-migrate"]) {
    await rm(stackDir(name), { recursive: true, force: true });
    await StackStore.delete(name);
  }
  await rm(join(config.appDataRoot, "ops-install"), { recursive: true, force: true });
});

/** Commands the job ran, in order, without `docker` and the `-f <file>` every one passes. */
let ran: string[] = [];
/** The compose file each command named with -f, in order. */
let files: string[] = [];
function record(argv: string[]): string {
  const f = argv.indexOf("-f");
  if (f !== -1) files.push(argv[f + 1]!);
  return argv.slice(1).filter((_, i) => f === -1 || (i !== f - 1 && i !== f)).join(" ");
}
/** What `docker compose config` answers. */
let resolved: unknown = { services: {} };
/** Runs at `docker compose up`, to inspect the state at that moment. */
let onUp: (cwd: string) => Promise<void> | void = () => {};
/** Exit code per command prefix, e.g. { "compose pull": 1 }. */
let exitCodes: Record<string, number> = {};

beforeEach(() => {
  ran = [];
  files = [];
  resolved = { services: { web: { image: "nginx" } } };
  onUp = () => {};
  exitCodes = {};
  spies.push(spyOn(processRunner, "capture").mockImplementation(async argv => {
    ran.push(record(argv));
    return { code: 0, stdout: JSON.stringify(resolved), stderr: "" };
  }));
  spies.push(spyOn(processRunner, "run").mockImplementation(async (argv, opts) => {
    const cmd = record(argv);
    ran.push(cmd);
    if (/^compose -p \S+ up/.test(cmd)) await onUp(opts.cwd);
    const code = Object.entries(exitCodes).find(([prefix]) => cmd.startsWith(prefix))?.[1] ?? 0;
    return code;
  }));
  spies.push(spyOn(DockerClient, "hasComposeDrift").mockResolvedValue(false));
  spies.push(spyOn(DockerClient, "listProjectContainers").mockResolvedValue({ ok: true, data: [] }));
  spies.push(spyOn(DockerClient, "listContainers").mockResolvedValue({ ok: true, data: [] }));
  // An update settles its badge from the digest on disk; no test may ask a real Docker.
  spies.push(spyOn(DockerClient, "getLocalDigest").mockResolvedValue(null));
  spies.push(spyOn(portProvider, "listeners").mockResolvedValue([]));
});

const manager = new JobManager();

async function runJob(body: (ctx: JobContext) => Promise<void>): Promise<{ job: JobSummary; log: string[] }> {
  const started = manager.start({ kind: "install", title: "test" }, body);
  if (!started.ok) throw new Error("not started");
  for (let i = 0; i < 400; i++) {
    const got = manager.get(started.job.id)!;
    if (got.job.status !== "running") return { job: got.job, log: got.log };
    await Bun.sleep(5);
  }
  throw new Error("job did not finish");
}

const exists = (p: string) => stat(p).then(() => true, () => false);
const COMPOSE = "services:\n  web:\n    image: nginx\n    environment:\n      TZ: $TZ\n    ports:\n      - 8080:80\n";

describe("install", () => {
  const name = "ops-install";
  beforeEach(async () => { await rm(stackDir(name), { recursive: true, force: true }); await StackStore.delete(name); });

  test("writes the compose file, .env and the managed row before docker compose up", async () => {
    let atUp: { compose: boolean; env: string; managed: boolean | undefined; title: string | null | undefined } | null = null;
    onUp = async cwd => {
      const row = await StackStore.findById(name);
      atUp = {
        compose: await exists(join(cwd, "docker-compose.yml")),
        env: await Bun.file(join(cwd, ".env")).text(),
        managed: row?.managed,
        title: row?.title,
      };
    };
    const req: DeployRequest = { name, compose: COMPOSE, env: "A=1\n", meta: { title: "Ops", icon: undefined } };
    const { job } = await runJob(ctx => runDeploy(ctx, "install", req));

    expect(job.status).toBe("done");
    expect(atUp).not.toBeNull();
    expect(atUp!.compose).toBe(true);
    expect(atUp!.managed).toBe(true);
    expect(atUp!.title).toBe("Ops");
    expect(atUp!.env).toStartWith("A=1\n");
    expect(atUp!.env).toContain(`TZ=${config.appTimeZone}`);   // the file uses $TZ
    expect(ran).toEqual([`compose -p ${name} config --format json`, `compose -p ${name} up -d`]);
    // Every command names the stack's own file, so Compose cannot pick a compose.yaml beside it.
    expect(files).toEqual([join(stackDir(name), "docker-compose.yml"), join(stackDir(name), "docker-compose.yml")]);
  });

  test("other env files are written 0600 before docker compose up", async () => {
    let atUp: { content: string; mode: number } | null = null;
    onUp = async cwd => {
      const path = join(cwd, "gopeed.env");
      atUp = { content: await Bun.file(path).text(), mode: (await stat(path)).mode & 0o777 };
    };
    const { job } = await runJob(ctx => runDeploy(ctx, "install", { name, compose: COMPOSE, envFiles: { "gopeed.env": "TOKEN=1\n" } }));
    expect(job.status).toBe("done");
    expect(atUp!).toEqual({ content: "TOKEN=1\n", mode: 0o600 });
  });

  test("a port conflict stops before up and removes what the install wrote", async () => {
    resolved = { services: { web: { ports: [{ target: 80, published: "8080" }] } } };
    spies.push(spyOn(portProvider, "listeners").mockResolvedValue([{ port: 8080, proto: "tcp", address: "0.0.0.0", process: "caddy", pid: 7 }]));
    const { job } = await runJob(ctx => runDeploy(ctx, "install", { name, compose: COMPOSE }));

    expect(job.status).toBe("failed");
    expect(job.error).toBe("Port conflict: port 8080/tcp (service web) is already used by process caddy (pid 7)");
    expect(ran.some(c => c.includes(" up"))).toBe(false);
    expect(await exists(stackDir(name))).toBe(false);
    expect(await StackStore.findById(name)).toBeNull();
  });

  test("a failed docker compose up removes the install, so it can simply be tried again", async () => {
    exitCodes = { [`compose -p ${name} up`]: 18 };
    const { job, log } = await runJob(ctx => runDeploy(ctx, "install", { name, compose: COMPOSE, meta: { title: "Ops" } }));
    expect(job.status).toBe("failed");
    expect(job.error).toBe("docker compose up failed (exit code 18)");
    expect(ran).toContain(`compose -p ${name} down --remove-orphans`);
    expect(log).toContain("Install failed: removing what it created");
    expect(await exists(stackDir(name))).toBe(false);
    expect(await StackStore.findById(name)).toBeNull();
    expect(await checkInstall({ name, compose: COMPOSE })).toBeNull();
  });

  test("a failure before docker compose up undoes the install without running down", async () => {
    spies.push(spyOn(StackStore, "claim").mockRejectedValue(new Error("database is locked")));
    const { job } = await runJob(ctx => runDeploy(ctx, "install", { name, compose: COMPOSE }));
    expect(job.error).toBe("database is locked");
    expect(ran.some(c => c.includes(" down"))).toBe(false);
    expect(await exists(stackDir(name))).toBe(false);
  });

  test("when docker compose down fails too, the files and row stay for a later clean-up", async () => {
    exitCodes = { [`compose -p ${name} up`]: 18, [`compose -p ${name} down`]: 1 };
    const { job, log } = await runJob(ctx => runDeploy(ctx, "install", { name, compose: COMPOSE }));
    expect(job.status).toBe("failed");
    expect(log.some(l => l.startsWith("Could not remove the stack's containers"))).toBe(true);
    expect(await exists(join(stackDir(name), "docker-compose.yml"))).toBe(true);
    expect((await StackStore.findById(name))?.managed).toBe(true);
  });

  test("checks again inside the job: a folder that appeared since the route checked is left untouched", async () => {
    await mkdir(stackDir(name), { recursive: true });
    await writeFile(join(stackDir(name), "notes.txt"), "mine");
    const { job } = await runJob(ctx => runDeploy(ctx, "install", { name, compose: COMPOSE }));
    expect(job.status).toBe("failed");
    expect(job.error).toContain("already exists");
    expect(await readdir(stackDir(name))).toEqual(["notes.txt"]);
  });

  test("creates missing bind folders under the data root, and only there", async () => {
    const inside = join(config.appDataRoot, name, "config");
    const outside = join(config.appDataRoot, "..", "elsewhere-ops");
    await rm(join(config.appDataRoot, name), { recursive: true, force: true });
    resolved = { services: { web: { volumes: [
      { type: "bind", source: inside, target: "/config" },
      { type: "bind", source: outside, target: "/x" },
      { type: "bind", source: join(config.appDataRoot, name, "app.conf"), target: "/app.conf" },
      { type: "volume", source: "named", target: "/data" },
    ] } } };
    const { job, log } = await runJob(ctx => runDeploy(ctx, "install", { name, compose: COMPOSE }));
    expect(job.status).toBe("done");
    expect(await exists(inside)).toBe(true);
    expect(await exists(outside)).toBe(false);
    expect(await exists(join(config.appDataRoot, name, "app.conf"))).toBe(false);   // a file mount is left alone
    expect(log.some(l => l.startsWith(`Created ${inside}`))).toBe(true);
  });

  test("bind folders: create_host_path false and a symlink out of the data root are left alone", async () => {
    const outside = join(config.appDataRoot, "..", "outside-ops");
    await rm(outside, { recursive: true, force: true });
    await mkdir(outside, { recursive: true });
    await rm(join(config.appDataRoot, name), { recursive: true, force: true });
    await mkdir(config.appDataRoot, { recursive: true });
    await symlink(outside, join(config.appDataRoot, name));
    const noCreate = join(config.appDataRoot, "ops-nocreate", "x");
    await rm(join(config.appDataRoot, "ops-nocreate"), { recursive: true, force: true });
    resolved = { services: { web: { volumes: [
      { type: "bind", source: join(config.appDataRoot, name, "config"), target: "/config" },
      { type: "bind", source: noCreate, target: "/x", bind: { create_host_path: false } },
    ] } } };
    const { job, log } = await runJob(ctx => runDeploy(ctx, "install", { name, compose: COMPOSE }));
    expect(job.status).toBe("done");
    expect(await exists(join(outside, "config"))).toBe(false);
    expect(await exists(noCreate)).toBe(false);
    expect(log.some(l => l.startsWith("Skipped") && l.includes("symlink"))).toBe(true);
    await rm(join(config.appDataRoot, name), { force: true });
    await rm(outside, { recursive: true, force: true });
  });

  test("folders are owned by the PUID and PGID in the stack's .env, else the configured ones", () => {
    expect(ownerFor("PUID=2001\nPGID: 2002\n", {})).toEqual({ puid: 2001, pgid: 2002 });
    expect(ownerFor("PUID=abc\n", {})).toEqual(config.appIds);
    expect(ownerFor("PUID=2001 # app user\nPGID='2002'\n", {})).toEqual({ puid: 2001, pgid: 2002 });
    expect(ownerFor("PUID=\n", {})).toEqual(config.appIds);     // empty is not uid 0
  });

  test("a PUID anpan-os runs with wins over .env, as it does in Compose", () => {
    expect(ownerFor("PUID=1000\nPGID=1000\n", { PUID: "2000" })).toEqual({ puid: 2000, pgid: 1000 });
  });

  test("anpan-os's own environment alone names an owner only when it sets both PUID and PGID", () => {
    expect(ownerFromShell({ PUID: "2000", PGID: " 2001 " })).toEqual({ puid: 2000, pgid: 2001 });
    expect(ownerFromShell({ PUID: "2000" })).toBeNull();
    expect(ownerFromShell({ PUID: "2000", PGID: "" })).toBeNull();
    expect(ownerFromShell({})).toBeNull();
  });

  test("an .env reference is resolved before it is used as an owner", () => {
    expect(ownerFor("PUID=${APP_UID:-2001}\nPGID=${APP_GID:-2001}\n", {})).toEqual({ puid: 2001, pgid: 2001 });
  });

  test("an install name Compose cannot use as a project name is refused before anything runs", async () => {
    for (const bad of ["Photos", "-photos", "_x"]) {
      expect((await checkInstall({ name: bad, compose: COMPOSE }))?.status).toBe(422);
    }
    expect(await checkInstall({ name: "photos-2", compose: COMPOSE })).toBeNull();
  });

  test("an undone install puts back a row that was there before, instead of deleting it", async () => {
    await StackStore.upsert({ id: name, title: "Found by the poll", icon: "box" });
    exitCodes = { [`compose -p ${name} up`]: 18 };
    const { job } = await runJob(ctx => runDeploy(ctx, "install", { name, compose: COMPOSE, meta: { title: "Ops" } }));
    expect(job.status).toBe("failed");
    const row = await StackStore.findById(name);
    expect(row?.title).toBe("Found by the poll");
    expect(row?.icon).toBe("box");
    expect(row?.managed).toBe(false);
  });

  test("an undone install removes the empty data folders it made, and keeps the rest", async () => {
    const appRoot = join(config.appDataRoot, name);
    await rm(appRoot, { recursive: true, force: true });
    const keep = join(config.appDataRoot, "ops-existing");
    await mkdir(keep, { recursive: true });
    resolved = { services: { web: { volumes: [
      { type: "bind", source: join(appRoot, "config"), target: "/config" },
      { type: "bind", source: join(appRoot, "data"), target: "/data" },
      { type: "bind", source: join(keep, "sub"), target: "/sub" },
    ] } } };
    // Something writes into one folder before up fails: that one, and its parent, stay.
    onUp = async () => { await writeFile(join(appRoot, "data", "written.db"), "x"); };
    exitCodes = { [`compose -p ${name} up`]: 18 };
    const { job } = await runJob(ctx => runDeploy(ctx, "install", { name, compose: COMPOSE }));
    expect(job.status).toBe("failed");
    expect(await exists(join(appRoot, "config"))).toBe(false);
    expect(await exists(join(appRoot, "data", "written.db"))).toBe(true);
    expect(await exists(join(keep, "sub"))).toBe(false);
    expect(await exists(keep)).toBe(true);     // it was there before the install
    await rm(appRoot, { recursive: true, force: true });
    await rm(keep, { recursive: true, force: true });
  });

  test("cancelled before up launches: no down is run, and the install is undone", async () => {
    let cancel = () => {};
    spies.push(spyOn(DockerClient, "hasComposeDrift").mockImplementation(async () => { cancel(); return false; }));
    const started = manager.start({ kind: "install", title: "test" }, ctx => runDeploy(ctx, "install", { name, compose: COMPOSE }));
    if (!started.ok) throw new Error("not started");
    cancel = () => manager.cancel(started.job.id);
    for (let i = 0; i < 400 && manager.get(started.job.id)!.job.status === "running"; i++) await Bun.sleep(5);
    expect(manager.get(started.job.id)!.job.status).toBe("cancelled");
    expect(ran.some(c => c.includes(" up") || c.includes(" down"))).toBe(false);
    expect(await exists(stackDir(name))).toBe(false);
  });

  test("checkInstall refuses a name that is taken, and a file with no services", async () => {
    expect(await checkInstall({ name, compose: "services: {}\n" })).toEqual({ status: 422, error: "The compose file defines no services" });
    expect((await checkInstall({ name, compose: "services: [" }))?.status).toBe(422);

    spies.push(spyOn(DockerClient, "listProjectContainers").mockResolvedValue({ ok: true, data: [{ Labels: {} }] } as never));
    expect((await checkInstall({ name, compose: COMPOSE }))?.status).toBe(409);
    while (spies.length) spies.pop()!.mockRestore();

    await Bun.write(join(stackDir(name), "docker-compose.yml"), COMPOSE);
    spies.push(spyOn(DockerClient, "listProjectContainers").mockResolvedValue({ ok: true, data: [] }));
    expect(await checkInstall({ name, compose: COMPOSE })).toEqual({
      status: 409, error: `A stack named "${name}" already exists. Choose another name, or edit that stack.`,
    });
  });

  test("checkInstall: an existing folder is taken even without a compose file; Docker unreachable is 503", async () => {
    await mkdir(stackDir(name), { recursive: true });
    expect((await checkInstall({ name, compose: COMPOSE }))?.status).toBe(409);
    await rm(stackDir(name), { recursive: true, force: true });
    spies.push(spyOn(DockerClient, "listProjectContainers").mockResolvedValue({ ok: false, error: "socket unavailable" } as never));
    expect((await checkInstall({ name, compose: COMPOSE }))?.status).toBe(503);
  });

  test("a top-level name: that is not the stack's is refused", async () => {
    expect(await checkInstall({ name, compose: `name: other\n${COMPOSE}` })).toEqual({
      status: 422,
      error: `The compose file is named "other", but the stack is "${name}". Make them match, or remove the top-level name:.`,
    });
    expect(await checkInstall({ name, compose: `name: ${name}\n${COMPOSE}` })).toBeNull();
  });
});

describe("redeploy", () => {
  const name = "ops-redeploy";
  beforeEach(async () => {
    await rm(stackDir(name), { recursive: true, force: true });
    await Bun.write(join(stackDir(name), "docker-compose.yml"), "services:\n  old:\n    image: old\n");
    await Bun.write(join(stackDir(name), ".env"), "OLD=1\n");
  });

  test("a file Compose rejects is not left in place: the previous files come back", async () => {
    spies.push(spyOn(processRunner, "capture").mockResolvedValue({ code: 1, stdout: "", stderr: "service \"web\" refers to undefined volume data" }));
    const { job } = await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: COMPOSE, env: "NEW=1\n" }));
    expect(job.status).toBe("failed");
    expect(job.error).toBe('Docker Compose rejected the file: service "web" refers to undefined volume data');
    expect(await Bun.file(join(stackDir(name), "docker-compose.yml")).text()).toBe("services:\n  old:\n    image: old\n");
    expect(await Bun.file(join(stackDir(name), ".env")).text()).toBe("OLD=1\n");
  });

  test("an omitted .env keeps the current one", async () => {
    const { job } = await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: "services:\n  web:\n    image: nginx\n" }));
    expect(job.status).toBe("done");
    expect(await Bun.file(join(stackDir(name), ".env")).text()).toBe("OLD=1\n");
  });

  test("other env files are written before Compose checks the file, and kept on success", async () => {
    await Bun.write(join(stackDir(name), "oidc.env"), "OLD=1\n");
    await chmod(join(stackDir(name), "oidc.env"), 0o640);
    let atCheck: Record<string, string> = {};
    spies.push(spyOn(processRunner, "capture").mockImplementation(async (argv, opts) => {
      ran.push(record(argv));
      atCheck = {
        gopeed: await Bun.file(join(opts.cwd, "gopeed.env")).text(),
        oidc: await Bun.file(join(opts.cwd, "oidc.env")).text(),
      };
      return { code: 0, stdout: JSON.stringify(resolved), stderr: "" };
    }));
    const envFiles = { "gopeed.env": "TOKEN=1\n", "oidc.env": "NEW=1\n" };
    const { job, log } = await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: COMPOSE, envFiles }));
    expect(job.status).toBe("done");
    expect(atCheck).toEqual({ gopeed: "TOKEN=1\n", oidc: "NEW=1\n" });
    expect(log).toContain("Wrote gopeed.env");
    expect((await stat(join(stackDir(name), "gopeed.env"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(stackDir(name), "oidc.env"))).mode & 0o777).toBe(0o640);
    // .env was not sent, so it is as it was.
    expect(await Bun.file(join(stackDir(name), ".env")).text()).toStartWith("OLD=1\n");
    // Each write renamed its file into place: nothing hidden is left beside them.
    expect((await readdir(stackDir(name))).filter(f => f.includes(".anpan-"))).toEqual([]);
  });

  test("when Compose rejects the file, other env files are put back, and new ones removed", async () => {
    await Bun.write(join(stackDir(name), "oidc.env"), "OLD=1\n");
    spies.push(spyOn(processRunner, "capture").mockResolvedValue({ code: 1, stdout: "", stderr: "env file missing" }));
    const envFiles = { "gopeed.env": "TOKEN=1\n", "oidc.env": "NEW=1\n" };
    const { job, log } = await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: COMPOSE, env: "NEW=1\n", envFiles }));
    expect(job.status).toBe("failed");
    expect(await Bun.file(join(stackDir(name), "oidc.env")).text()).toBe("OLD=1\n");
    expect(await exists(join(stackDir(name), "gopeed.env"))).toBe(false);
    expect(await Bun.file(join(stackDir(name), ".env")).text()).toBe("OLD=1\n");
    expect(log.some(l => l.startsWith("Restored the previous compose and env files"))).toBe(true);
    // Put back from what the deploy kept of them, and nothing else left beside them.
    expect((await readdir(stackDir(name))).sort()).toEqual([".env", "docker-compose.yml", "oidc.env"]);
  });

  test("a file that cannot be put back does not stop the others being restored", async () => {
    await Bun.write(join(stackDir(name), "oidc.env"), "OLD=1\n");
    await Bun.write(join(stackDir(name), "admin.env"), "OLD=1\n");
    // While Compose checks, oidc.env becomes a folder, which a restore refuses to write over.
    spies.push(spyOn(processRunner, "capture").mockImplementation(async (_argv, opts) => {
      await rm(join(opts.cwd, "oidc.env"));
      await mkdir(join(opts.cwd, "oidc.env"));
      return { code: 1, stdout: "", stderr: "env file missing" };
    }));
    const envFiles = { "gopeed.env": "TOKEN=1\n", "oidc.env": "NEW=1\n", "admin.env": "NEW=1\n" };
    const { job, log } = await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: COMPOSE, env: "NEW=1\n", envFiles }));

    expect(job.status).toBe("failed");
    expect(job.error).toContain("Docker Compose rejected the file");
    // Everything else is as it was: the new file removed, the rest put back.
    expect(await exists(join(stackDir(name), "gopeed.env"))).toBe(false);
    expect(await Bun.file(join(stackDir(name), "docker-compose.yml")).text()).toBe("services:\n  old:\n    image: old\n");
    expect(await Bun.file(join(stackDir(name), ".env")).text()).toBe("OLD=1\n");
    expect(await Bun.file(join(stackDir(name), "admin.env")).text()).toBe("OLD=1\n");
    // And the one that could not be is named in the log.
    expect(log).toContain("Could not put back every file as it was; check these by hand:");
    expect(log.some(l => l.includes("oidc.env:") && l.includes("not a regular file"))).toBe(true);
    expect(log.some(l => l.startsWith("Restored the previous"))).toBe(false);
  });

  test("an env file that is a link is refused, and nothing is written through it", async () => {
    const target = join(stackDir(name), "..", "ops-redeploy-target.env");
    await Bun.write(target, "KEEP=1\n");
    await symlink(target, join(stackDir(name), "linked.env"));
    try {
      const { job } = await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: COMPOSE, envFiles: { "linked.env": "PWNED=1\n" } }));
      expect(job.status).toBe("failed");
      expect(job.error).toContain("linked.env is a link");
      expect(await Bun.file(target).text()).toBe("KEEP=1\n");
      expect(ran.some(c => c.includes(" up"))).toBe(false);
    } finally {
      await rm(target, { force: true });
    }
  });

  test("a .env that is a link still deploys while unchanged, but is not written through", async () => {
    const target = join(stackDir(name), "..", "ops-redeploy-dotenv.env");
    await Bun.write(target, "LINKED=1\n");
    await rm(join(stackDir(name), ".env"));
    await symlink(target, join(stackDir(name), ".env"));
    try {
      const plain = "services:\n  web:\n    image: nginx\n";
      expect((await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: plain }))).job.status).toBe("done");
      const { job } = await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: plain, env: "PWNED=1\n" }));
      expect(job.status).toBe("failed");
      expect(await Bun.file(target).text()).toBe("LINKED=1\n");
    } finally {
      await rm(target, { force: true });
    }
  });

  test("a .env left unread names no owner: a missing bind folder stops the deploy, and its files come back", async () => {
    const target = join(stackDir(name), "..", "ops-redeploy-ids.env");
    await Bun.write(target, "PUID=4242\nPGID=4242\n");
    await rm(join(stackDir(name), ".env"));
    await symlink(target, join(stackDir(name), ".env"));
    const data = join(config.appDataRoot, name, "data");
    await rm(join(config.appDataRoot, name), { recursive: true, force: true });
    resolved = { services: { web: { volumes: [{ type: "bind", source: data, target: "/data" }] } } };
    const saved = { PUID: process.env.PUID, PGID: process.env.PGID };
    delete process.env.PUID;
    delete process.env.PGID;
    const plain = "services:\n  web:\n    image: nginx\n";
    try {
      const { job, log } = await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: plain, envFiles: { "gopeed.env": "TOKEN=1\n" } }));
      expect(job.status).toBe("failed");
      // Named, with the way out; no folder made with a guessed owner, nor left to Docker to make as root.
      expect(job.error).toContain(data);
      expect(job.error).toContain("Set PUID and PGID for anpan-os, or make the stack's .env a regular file (not a link)");
      expect(await exists(data)).toBe(false);
      expect(log.some(l => l.startsWith("Created"))).toBe(false);
      expect(ran.some(c => c.includes(" up"))).toBe(false);
      // Through the redeploy's rollback: the compose file and env files are as they were.
      expect(await Bun.file(join(stackDir(name), "docker-compose.yml")).text()).toBe("services:\n  old:\n    image: old\n");
      expect(await exists(join(stackDir(name), "gopeed.env"))).toBe(false);
      expect(await Bun.file(target).text()).toBe("PUID=4242\nPGID=4242\n");
      expect(log.some(l => l.startsWith("Restored the previous"))).toBe(true);
      // Where anpan-os's own environment sets both, Compose takes them over .env: those are used.
      process.env.PUID = "4242";
      process.env.PGID = "4243";
      const again = await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: plain }));
      expect(again.job.status).toBe("done");
      expect(await exists(data)).toBe(true);
      // A bind folder that exists needs no owner: without them again, the deploy goes ahead.
      delete process.env.PUID;
      delete process.env.PGID;
      expect((await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: plain }))).job.status).toBe("done");
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(target, { force: true });
      await rm(join(config.appDataRoot, name), { recursive: true, force: true });
    }
  });

  test("a .env left unread names no owner: a missing source with a dot in its name stops the deploy too", async () => {
    const target = join(stackDir(name), "..", "ops-redeploy-dotted.env");
    await Bun.write(target, "PUID=4242\nPGID=4242\n");
    await rm(join(stackDir(name), ".env"));
    await symlink(target, join(stackDir(name), ".env"));
    const dotted = join(config.appDataRoot, name, "config.d");
    await rm(join(config.appDataRoot, name), { recursive: true, force: true });
    resolved = { services: { web: { volumes: [{ type: "bind", source: dotted, target: "/config.d" }] } } };
    const saved = { PUID: process.env.PUID, PGID: process.env.PGID };
    delete process.env.PUID;
    delete process.env.PGID;
    const plain = "services:\n  web:\n    image: nginx\n";
    try {
      const { job, log } = await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: plain }));
      expect(job.status).toBe("failed");
      // Named, with the way out, and that anpan-os does not make it whoever the owner is.
      expect(job.error).toContain(`${dotted} does not exist yet`);
      expect(job.error).toContain(`anpan-os does not create ${dotted} for any owner`);
      expect(await exists(dotted)).toBe(false);
      expect(ran.some(c => c.includes(" up"))).toBe(false);
      expect(await Bun.file(join(stackDir(name), "docker-compose.yml")).text()).toBe("services:\n  old:\n    image: old\n");
      expect(log.some(l => l.startsWith("Restored the previous"))).toBe(true);
      // With an owner known, it is left to the user as before: not created, and no refusal.
      process.env.PUID = "4242";
      process.env.PGID = "4243";
      expect((await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: plain }))).job.status).toBe("done");
      expect(await exists(dotted)).toBe(false);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(target, { force: true });
      await rm(join(config.appDataRoot, name), { recursive: true, force: true });
    }
  });

  test("an env file sent unchanged is left alone, inode and all; a changed one is replaced", async () => {
    const at = (file: string) => join(stackDir(name), file);
    await Bun.write(at("oidc.env"), "OLD=1\n");
    await Bun.write(at("gopeed.env"), "OLD=1\n");
    const inode = async (file: string) => (await stat(at(file))).ino;
    const before = { env: await inode(".env"), oidc: await inode("oidc.env"), gopeed: await inode("gopeed.env") };
    const plain = "services:\n  web:\n    image: nginx\n";
    const envFiles = { "oidc.env": "OLD=1\n", "gopeed.env": "NEW=1\n" };
    const { job, log } = await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: plain, env: "OLD=1\n", envFiles }));
    expect(job.status).toBe("done");
    expect(await inode(".env")).toBe(before.env);
    expect(await inode("oidc.env")).toBe(before.oidc);
    expect(log).not.toContain("Wrote oidc.env");
    expect(await inode("gopeed.env")).not.toBe(before.gopeed);
    expect(await Bun.file(at("gopeed.env")).text()).toBe("NEW=1\n");
    expect(log).toContain("Wrote gopeed.env");
    // A .env that changes is replaced.
    expect((await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: plain, env: "NEW=1\n" }))).job.status).toBe("done");
    expect(await inode(".env")).not.toBe(before.env);
    expect(await Bun.file(at(".env")).text()).toBe("NEW=1\n");
  });

  test("a rollback removes a file the deploy created only while it is still that file", async () => {
    // While Compose checks, someone replaces the file the deploy made with one of their own.
    spies.push(spyOn(processRunner, "capture").mockImplementation(async (_argv, opts) => {
      await rm(join(opts.cwd, "gopeed.env"));
      await Bun.write(join(opts.cwd, "gopeed.env"), "THEIRS=1\n");
      return { code: 1, stdout: "", stderr: "rejected" };
    }));
    const { job, log } = await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: COMPOSE, env: "NEW=1\n", envFiles: { "gopeed.env": "TOKEN=1\n" } }));
    expect(job.status).toBe("failed");
    expect(job.error).toBe("Docker Compose rejected the file: rejected");
    // Theirs is left, and said so; the rest is put back.
    expect(await Bun.file(join(stackDir(name), "gopeed.env")).text()).toBe("THEIRS=1\n");
    expect(await Bun.file(join(stackDir(name), ".env")).text()).toBe("OLD=1\n");
    expect(await Bun.file(join(stackDir(name), "docker-compose.yml")).text()).toBe("services:\n  old:\n    image: old\n");
    expect(log).toContain("Could not put back every file as it was; check these by hand:");
    expect(log.some(l => l.includes("gopeed.env:") && l.includes("no longer the file this deploy made"))).toBe(true);
  });

  describe("a created env file whose read-back fails", () => {
    /** The server's read-back of gopeed.env, made to fail once the file is there; `then` runs first. */
    function failReadBack(then: (path: string) => Promise<void> = async () => {}) {
      const realRead = envFiles.readEnvFileWithId;
      spies.push(spyOn(envFiles, "readEnvFileWithId").mockImplementation(async (dir, file, maxBytes) => {
        // The read kept for the rollback finds nothing there yet, and goes through as it is.
        if (file === "gopeed.env" && await exists(join(dir, file))) {
          await then(join(dir, file));
          throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
        }
        return realRead(dir, file, maxBytes);
      }));
    }

    test("is removed by the rollback: the writer said which file it made", async () => {
      failReadBack();
      const { job, log } = await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: COMPOSE, env: "NEW=1\n", envFiles: { "gopeed.env": "TOKEN=1\n" } }));
      expect(job.status).toBe("failed");
      expect(job.error).toContain("gopeed.env could not be read back after it was written");
      expect(await exists(join(stackDir(name), "gopeed.env"))).toBe(false);
      expect(await Bun.file(join(stackDir(name), ".env")).text()).toBe("OLD=1\n");
      expect(await Bun.file(join(stackDir(name), "docker-compose.yml")).text()).toBe("services:\n  old:\n    image: old\n");
      expect(log.some(l => l.startsWith("Restored the previous"))).toBe(true);
      expect((await readdir(stackDir(name))).sort()).toEqual([".env", "docker-compose.yml"]);
    });

    test("a file swapped in for it afterwards is left, and named", async () => {
      // Moved out of the folder, not deleted: kept alive, its inode cannot be given to the
      // file that takes its name, so the two can never share an identity.
      const keptAway = join(stackDir(name), "..", `${name}-gopeed-kept-away.tmp`);
      failReadBack(async path => {
        await rename(path, keptAway);
        await Bun.write(path, "THEIRS=1\n");
      });
      const { job, log } = await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: COMPOSE, env: "NEW=1\n", envFiles: { "gopeed.env": "TOKEN=1\n" } }));
      expect(job.status).toBe("failed");
      expect(await Bun.file(join(stackDir(name), "gopeed.env")).text()).toBe("THEIRS=1\n");
      expect(await Bun.file(join(stackDir(name), ".env")).text()).toBe("OLD=1\n");
      expect(log.some(l => l.includes("gopeed.env:") && l.includes("no longer the file this deploy made"))).toBe(true);
      await rm(keptAway, { force: true });
    });
  });

  test("a write that fails before its rename leaves the file as it was, and the rollback writes it back all the same", async () => {
    const realRename = fsPromises.rename;
    spies.push(spyOn(fsPromises, "rename").mockImplementation((async (from: string, to: string) => {
      if (to.endsWith("/.env") && (await Bun.file(from).text()).startsWith("NEW=1\n")) {
        throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
      }
      return realRename(from, to);
    }) as typeof fsPromises.rename));
    const { job, log } = await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: COMPOSE, env: "NEW=1\n" }));
    expect(job.status).toBe("failed");
    expect(job.error).toContain("EIO");
    expect(await Bun.file(join(stackDir(name), ".env")).text()).toBe("OLD=1\n");
    expect(log.some(l => l.startsWith("Restored the previous"))).toBe(true);
    expect((await readdir(stackDir(name))).sort()).toEqual([".env", "docker-compose.yml"]);
  });

  describe("an omitted .env is read as the folder's owner, never with root's rights", () => {
    /** Every request a worker was asked for. */
    let sent: WorkerRequest[] = [];
    const realRun = envWorker.run;
    beforeEach(() => {
      sent = [];
      fileWorkerPolicy.mode = "always";
      envWorker.run = async (who, request, host) => { sent.push(request); return realRun(who, request, host); };
    });
    afterEach(() => {
      fileWorkerPolicy.mode = "auto";
      envWorker.run = realRun;
    });
    // Run as root, the folder is root's own and no worker is used: nothing to watch.
    const workerTest = process.geteuid?.() === 0 ? test.skip : test;

    workerTest("a .env linked to a file the owner cannot be sent is not read, and none of it reaches a worker", async () => {
      const secret = join(stackDir(name), "..", "ops-redeploy-secret.env");
      await Bun.write(secret, "ROOT_ONLY_SECRET=hunter2\n");
      await rm(join(stackDir(name), ".env"));
      await symlink(secret, join(stackDir(name), ".env"));
      try {
        // $TZ in the compose file: a platform default would be appended to whatever was read.
        const { job, log } = await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: COMPOSE }));
        expect(job.status).toBe("done");
        // Asked of the owner's worker, which refuses a link; nothing derived from it was sent.
        expect(sent.some(r => r.op === "read-env" && r.name === ".env")).toBe(true);
        expect(JSON.stringify(sent)).not.toContain("ROOT_ONLY_SECRET");
        expect(sent.some(r => r.op === "write-env" && r.name === ".env")).toBe(false);
        expect(log.some(l => l.includes(".env was not read") && l.includes("is a link"))).toBe(true);
        expect(await Bun.file(secret).text()).toBe("ROOT_ONLY_SECRET=hunter2\n");
      } finally {
        await rm(secret, { force: true });
      }
    });

    workerTest("a worker that did nothing leaves its file out of the rollback, which is then not a file found gone", async () => {
      envWorker.run = async (who, request, host) => {
        if (request.op === "write-env") throw new WorkerRefusalError("The file worker did nothing: it is not who it was meant to be");
        return realRun(who, request, host);
      };
      const { job, log } = await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: COMPOSE, env: "NEW=1\n" }));
      expect(job.status).toBe("failed");
      expect(job.error).toContain("did nothing");
      expect(await Bun.file(join(stackDir(name), ".env")).text()).toBe("OLD=1\n");
      expect(log.some(l => l.startsWith("Restored the previous"))).toBe(true);
      expect(log).not.toContain("Could not put back every file as it was; check these by hand:");
    });

    workerTest("an env file sent unchanged costs only the read kept for the rollback: nothing is written", async () => {
      await Bun.write(join(stackDir(name), "gopeed.env"), "OLD=1\n");
      const plain = "services:\n  web:\n    image: nginx\n";
      const { job } = await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: plain, env: "OLD=1\n", envFiles: { "gopeed.env": "OLD=1\n" } }));
      expect(job.status).toBe("done");
      // The owner's read is what the content is compared with; the owner tampering with it is
      // out of scope (they can change their own file at any time anyway).
      expect(sent.map(r => r.op)).toEqual(["read-env", "read-env"]);
    });

    workerTest("a rollback does not send the old content to whoever owns the folder now", async () => {
      // FileHandle's prototype, taken from a handle: node:fs/promises does not export the class.
      const probe = await fsPromises.open(join(stackDir(name), ".env"), "r");
      const proto = Object.getPrototypeOf(probe) as FileHandle;
      await probe.close();
      // While Compose checks, the stack folder is given to another user: from then on, the
      // folder held for each env file operation says so.
      let given = false;
      const realStat = proto.stat as (this: FileHandle, ...args: unknown[]) => Promise<Stats>;
      spies.push(spyOn(proto, "stat").mockImplementation(async function (this: FileHandle, ...args: unknown[]) {
        const s = await realStat.apply(this, args);
        return given && s.isDirectory() ? Object.assign(s, { uid: s.uid + 1 }) : s;
      } as FileHandle["stat"]));
      spies.push(spyOn(processRunner, "capture").mockImplementation(async () => {
        given = true;
        return { code: 1, stdout: "", stderr: "rejected" };
      }));
      const plain = "services:\n  web:\n    image: nginx\n";
      const { job, log } = await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: plain, env: "NEW=1\n" }));
      expect(job.status).toBe("failed");
      expect(job.error).toBe("Docker Compose rejected the file: rejected");
      // The deploy's own write went out; the old content never did.
      expect(sent.flatMap(r => r.op === "write-env" ? [r.content] : [])).toEqual(["NEW=1\n"]);
      expect(await Bun.file(join(stackDir(name), ".env")).text()).toBe("NEW=1\n");
      expect(log).toContain("Could not put back every file as it was; check these by hand:");
      expect(log.some(l => l.includes(".env:") && l.includes("not handed to another user"))).toBe(true);
      // The rest is put back.
      expect(await Bun.file(join(stackDir(name), "docker-compose.yml")).text()).toBe("services:\n  old:\n    image: old\n");
    });

    workerTest("a .env built on the one read goes only to the owner it was read as", async () => {
      const probe = await fsPromises.open(join(stackDir(name), ".env"), "r");
      const proto = Object.getPrototypeOf(probe) as FileHandle;
      await probe.close();
      // Once .env has been read, the stack folder is given to another user.
      let given = false;
      const realStat = proto.stat as (this: FileHandle, ...args: unknown[]) => Promise<Stats>;
      spies.push(spyOn(proto, "stat").mockImplementation(async function (this: FileHandle, ...args: unknown[]) {
        const s = await realStat.apply(this, args);
        return given && s.isDirectory() ? Object.assign(s, { uid: s.uid + 1 }) : s;
      } as FileHandle["stat"]));
      envWorker.run = async (who, request, host) => {
        sent.push(request);
        const reply = await realRun(who, request, host);
        if (request.op === "read-env" && request.name === ".env") given = true;
        return reply;
      };
      // $TZ in the compose file: a platform default is added to what was read, so .env is written.
      const { job, log } = await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: COMPOSE }));
      expect(job.status).toBe("failed");
      expect(job.error).toContain("not handed to another user");
      // Refused before anything carrying the old content was sent.
      expect(sent.some(r => r.op === "write-env")).toBe(false);
      expect(await Bun.file(join(stackDir(name), ".env")).text()).toBe("OLD=1\n");
      // The deploy's rollback ran: the compose file is as it was.
      expect(await Bun.file(join(stackDir(name), "docker-compose.yml")).text()).toBe("services:\n  old:\n    image: old\n");
      expect(log.some(l => l.startsWith("Restored the previous"))).toBe(true);
    });

    workerTest("a .env the owner can read is built on as before: the platform defaults are added to it", async () => {
      const { job, log } = await runJob(ctx => runDeploy(ctx, "redeploy", { name, compose: COMPOSE }));
      expect(job.status).toBe("done");
      expect(sent.map(r => r.op)).toContain("read-env");
      const text = await Bun.file(join(stackDir(name), ".env")).text();
      expect(text).toStartWith("OLD=1\n");
      expect(text).toContain("TZ=");
      expect(log.some(l => l.startsWith("Added to .env: TZ"))).toBe(true);
    });
  });

  test("checkRedeploy refuses env file names that are not plain *.env, and .env among them", async () => {
    for (const bad of ["../x.env", "a/b.env", "x.txt", ".env"]) {
      const envFiles: Record<string, string> = { [bad]: "" };
      expect((await checkRedeploy({ name, compose: COMPOSE, envFiles }))?.status).toBe(422);
    }
    expect(await checkRedeploy({ name, compose: COMPOSE, envFiles: { "gopeed.env": "" } })).toBeNull();
  });

  test("checkRedeploy refuses a stack anpan-os has no file for", async () => {
    expect((await checkRedeploy({ name: "ops-never", compose: COMPOSE }))?.status).toBe(404);
    expect(await checkRedeploy({ name, compose: COMPOSE })).toBeNull();
  });
});

describe("update-all", () => {
  beforeEach(async () => {
    for (const n of ["ops-u1", "ops-u2"]) {
      await Bun.write(join(stackDir(n), "docker-compose.yml"), "services:\n  a:\n    image: a\n");
    }
  });

  test("carries on past a failure and names every stack that did not update", async () => {
    let pulls = 0;
    spies.push(spyOn(processRunner, "run").mockImplementation(async (argv, opts) => {
      const cmd = record(argv);
      ran.push(`${opts.cwd.split("/").pop()}: ${cmd}`);
      return cmd.endsWith(" pull") && ++pulls === 1 ? 1 : 0;
    }));
    const { job, log } = await runJob(ctx => runUpdateAll(ctx, ["ops-u1", "ops-missing", "ops-u2"]));

    expect(job.status).toBe("failed");
    expect(job.error).toBe("2 of 3 stacks did not update: ops-u1, ops-missing");
    expect(job.progress).toEqual({ done: 3, total: 3 });
    expect(ran).toEqual(["ops-u1: compose -p ops-u1 pull", "ops-u2: compose -p ops-u2 pull", "ops-u2: compose -p ops-u2 up -d"]);
    expect(log).toContain("✓ ops-u2 updated");
  });

  test("clears the update badge of each stack that updated, and only those", async () => {
    await UpdateCheckStore.purge();
    const run = await UpdateCheckStore.createRun(false, 2);
    for (const stack of ["ops-u1", "ops-u2"]) {
      await UpdateCheckStore.putResult(run.id, { stack, image: "ghcr.io/acme/a:1", hasUpdate: true, localDigest: "sha256:old", remoteDigest: "sha256:new" });
    }
    spies.push(spyOn(DockerClient, "getLocalDigest").mockResolvedValue("sha256:new"));
    // ops-u1's pull fails, ops-u2's succeeds.
    spies.push(spyOn(processRunner, "run").mockImplementation(async (argv, opts) => {
      const cmd = record(argv);
      return cmd.endsWith(" pull") && opts.cwd.endsWith("ops-u1") ? 1 : 0;
    }));

    const { job } = await runJob(ctx => runUpdateAll(ctx, ["ops-u1", "ops-u2"]));

    expect(job.status).toBe("failed");
    const outdated = (await UpdateCheckStore.outdated()).map(r => r.stack);
    expect(outdated).toEqual(["ops-u1"]);
    await UpdateCheckStore.purge();
  });

  test("a single stack update clears its badge too", async () => {
    await UpdateCheckStore.purge();
    const run = await UpdateCheckStore.createRun(false, 1);
    await UpdateCheckStore.putResult(run.id, { stack: "ops-u1", image: "ghcr.io/acme/a:1", hasUpdate: true, localDigest: "sha256:old", remoteDigest: "sha256:new" });
    spies.push(spyOn(DockerClient, "getLocalDigest").mockResolvedValue("sha256:new"));

    const { job } = await runJob(ctx => runUpdate(ctx, "ops-u1", stackDir("ops-u1")));

    expect(job.status).toBe("done");
    expect(await UpdateCheckStore.outdated()).toEqual([]);
    await UpdateCheckStore.purge();
  });

  test("a stack whose up fails keeps its badge even though its pull worked", async () => {
    await UpdateCheckStore.purge();
    const run = await UpdateCheckStore.createRun(false, 1);
    await UpdateCheckStore.putResult(run.id, { stack: "ops-u1", image: "ghcr.io/acme/a:1", hasUpdate: true, localDigest: "sha256:old", remoteDigest: "sha256:new" });
    spies.push(spyOn(DockerClient, "getLocalDigest").mockResolvedValue("sha256:new"));
    exitCodes = { "compose -p ops-u1 up": 1 };

    const { job } = await runJob(ctx => runUpdateAll(ctx, ["ops-u1"]));

    expect(job.status).toBe("failed");
    expect((await UpdateCheckStore.outdated()).map(r => r.stack)).toEqual(["ops-u1"]);
    await UpdateCheckStore.purge();
  });
});

describe("migrate", () => {
  const name = "ops-migrate";
  beforeEach(async () => { await rm(stackDir(name), { recursive: true, force: true }); });

  test("refuses before writing anything when Docker runs services the file does not define", async () => {
    spies.push(spyOn(DockerClient, "listProjectContainers").mockResolvedValue({
      ok: true, data: [{ Labels: { "com.docker.compose.service": "web" } }, { Labels: { "com.docker.compose.service": "worker" } }],
    } as never));
    const { job } = await runJob(ctx => runMigrate(ctx, name, "services:\n  web:\n    image: x\n", "/var/lib/casaos/apps/x/docker-compose.yml", {}));
    expect(job.status).toBe("failed");
    expect(job.error).toContain("worker");
    expect(await exists(stackDir(name))).toBe(false);
  });

  test("a failed recreate that moved nothing removes the copy and leaves the stack unmanaged", async () => {
    exitCodes = { [`compose -p ${name} up`]: 1 };
    spies.push(spyOn(DockerClient, "listProjectComposeSources").mockResolvedValue({
      ok: true, data: [{ container: "x", configFiles: ["/var/lib/casaos/apps/x/docker-compose.yml"], workingDir: "" }],
    }));
    const { job, log } = await runJob(ctx => runMigrate(ctx, name, "services:\n  web:\n    image: x\n", "/src.yml", { title: "M" }));
    expect(job.status).toBe("failed");
    expect(await exists(stackDir(name))).toBe(false);
    expect((await StackStore.findById(name))?.managed ?? false).toBe(false);
    expect(log.some(l => l.includes("still runs from CasaOS"))).toBe(true);
  });

  test("a failed recreate that moved some containers keeps the copy for Repair", async () => {
    exitCodes = { [`compose -p ${name} up`]: 1 };
    spies.push(spyOn(DockerClient, "listProjectComposeSources").mockResolvedValue({
      ok: true, data: [{ container: "x", configFiles: [join(stackDir(name), "docker-compose.yml")], workingDir: "" }],
    }));
    const { log } = await runJob(ctx => runMigrate(ctx, name, "services:\n  web:\n    image: x\n", "/src.yml", {}));
    expect(await exists(join(stackDir(name), "docker-compose.yml"))).toBe(true);
    expect(log.some(l => l.includes("use Repair"))).toBe(true);
  });

  test("copies the file, records the stack with its metadata, then recreates", async () => {
    const { job } = await runJob(ctx => runMigrate(ctx, name, "services:\n  web:\n    image: x\n", "/src.yml", { title: "Migrated" }));
    expect(job.status).toBe("done");
    expect(await Bun.file(join(stackDir(name), "docker-compose.yml")).text()).toBe("services:\n  web:\n    image: x\n");
    const row = await StackStore.findById(name);
    expect(row?.managed).toBe(true);
    expect(row?.title).toBe("Migrated");
    expect(ran).toEqual([`compose -p ${name} up -d --remove-orphans --force-recreate`]);
  });
});

describe("StackStore.claim", () => {
  test("sets managed on a row the stack poll inserted first, which upsert never did", async () => {
    await StackStore.delete("ops-claim");
    await StackStore.upsert({ id: "ops-claim" });                 // the poll wins the race
    await StackStore.upsert({ id: "ops-claim", managed: true });  // the old install path: no effect
    expect((await StackStore.findById("ops-claim"))?.managed).toBe(false);

    await StackStore.claim("ops-claim", { title: "Mine", icon: undefined });
    const row = await StackStore.findById("ops-claim");
    expect(row?.managed).toBe(true);
    expect(row?.title).toBe("Mine");
  });
});

describe("repair", () => {
  test("refuses to take over an external stack without the caller's consent, checked inside the job", async () => {
    spies.push(spyOn(composeSource, "buildComposeSourceReport").mockResolvedValue({
      stack: "ops-ext", status: "external", needsRepair: false, expected: "/x", expectedExists: false,
      containers: [], foreignPaths: ["/elsewhere/docker-compose.yml"],
    } as never));
    const adopt = spyOn(composeSource, "adoptComposeFile");
    spies.push(adopt);
    const { job } = await runJob(ctx => runRepair(ctx, "ops-ext"));
    expect(job.status).toBe("failed");
    expect(job.error).toContain("managed outside anpan-os");
    expect(adopt).not.toHaveBeenCalled();
  });
});
