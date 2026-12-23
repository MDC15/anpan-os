/**
 * The stack operations that run as jobs: install, redeploy, update, update-all, migrate and
 * repair.
 *
 * Each has two halves:
 * - A `check…` function the route calls before starting a job, so a request that cannot
 *   succeed gets a real status code (404, 409, 422) instead of a job that fails at once.
 * - A `run…` function, the job body, which does the work and reports through its
 *   {@link JobContext}.
 *
 * An install or redeploy writes every file and the stack's row *before* the first
 * `docker compose up`. The browser used to send the metadata and the `.env` afterwards, in
 * separate requests, so the first start ran without the env file, and a tab closed
 * mid-install left a stack with neither.
 */
import { basename, join, dirname, resolve, sep } from "node:path";
import { chown, mkdir, readdir, realpath, rm, rmdir, stat } from "node:fs/promises";
import { parse } from "yaml";
import { config } from "../config";
import { bins } from "./commands";
import { DockerClient, normalizeComposePath } from "./docker";
import { JobError, processRunner, type JobContext } from "./jobs";
import { reservePaths } from "./path-reservations";
import { canonicalOf } from "./path-guard";
import { withPlatformDefaults, resolvedEnvValue } from "./app-env";
import { resolveWithin } from "./path-guard";
import { describeConflicts, findPortConflicts, publishedPorts } from "./port-check";
import { StackStore } from "../stores/stack-store";
import { CASAOS_APPS_DIR } from "./platform";
import { COMPOSE_FILE, composeCommand } from "./compose-cmd";
import { PROJECT_NAME_RE } from "../constants/stack";
import { invalidateOriginCache } from "../plugins/routeDocker";
import { buildComposeSourceReport, adoptComposeFile, findOrphanServices } from "./compose-source";
import { updateChecker } from "./update-checker";
import { EnvFileError, envBackupName, readEnvFile } from "./env-files";
import {
  discardEnvBackupAsOwner, readEnvFileAsOwner, rollbackEnvFileAsOwner, settleEnvFiles, writeEnvFileAsOwner, writeWasUndone,
} from "./file-worker/as-owner";
import { DEFAULT_ENV_FILE, envFileEntries, isEnvFileName } from "../constants/env-file";
import { WorkerRefusalError, WorkerUnavailableError } from "./file-worker/client";

/** Stack metadata a deploy may set: what the home tile and its links show. */
export interface StackMeta {
  title?:       string | null;
  icon?:        string | null;
  tagline?:     string | null;
  portMap?:     string | null;
  scheme?:      string | null;
  indexPath?:   string | null;
  mainService?: string | null;
  address?:     string | null;
  /** Host links as stored: JSON text from `checkHostLinks`, never a client's raw value. */
  hostLinks?:   string | null;
  note?:        string | null;
  openMode?:    string | null;
}

export interface DeployRequest {
  name:    string;
  compose: string;
  /** The stack's `.env`. Omitted keeps the current file (redeploy) or none (install). */
  env?:    string;
  /**
   * Other env files of the stack (`gopeed.env`), by name, for services that read them
   * through `env_file:`. Only those named are written; the rest stay as they are. `.env`
   * is not one of them: it is `env`, as Compose's interpolation file has its own handling.
   */
  envFiles?: Record<string, string>;
  meta?:   StackMeta;
}

/** Most extra env files one deploy may write. */
export const MAX_ENV_FILES = 50;

/** A refusal for the route to send as it stands. */
export interface Refusal {
  status: 404 | 409 | 422 | 503;
  error:  string;
}

export function stackDir(name: string): string {
  return join(config.composeFolder, name);
}

/**
 * Whether `name` has a folder in the compose folder under exactly that spelling, and one
 * that stays inside it.
 *
 * On a case-insensitive filesystem (macOS) `App` opens the folder `app`, but jobs hold the
 * stack by name as given: a write or a redeploy through `App` would not see a job running
 * as `app`. Only an entry listed with the very same name counts, so the two can never part.
 *
 * A stack entry that is a link is followed only while it lands inside the compose folder:
 * one pointing elsewhere would let env files be read and written anywhere it points, so it
 * counts as no stack at all.
 */
export async function hasStackFolder(name: string): Promise<boolean> {
  const root = config.composeFolder;
  const names = await readdir(root).catch(() => [] as string[]);
  if (!names.includes(name)) return false;
  try {
    const [realRoot, real] = await Promise.all([realpath(root), realpath(join(root, name))]);
    const inside = realRoot === sep || real === realRoot || real.startsWith(realRoot + sep);
    return inside && (await stat(real)).isDirectory();
  } catch {
    return false;
  }
}

function docker(): string {
  if (!bins.docker) throw new JobError("Docker is not available on this system");
  return bins.docker;
}

function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

async function readIfExists(path: string): Promise<string | null> {
  const file = Bun.file(path);
  return (await file.exists()) ? file.text() : null;
}

/**
 * The most of a stack's `.env` a redeploy that sends none will read to build on. The owner's
 * worker sends it back as one line of the protocol, which caps at 8 MiB even for text the
 * JSON has to escape; a real `.env` is a few kilobytes.
 */
const MAX_BASE_ENV_BYTES = 1024 * 1024;

/** An env file refused for its name or for being a link, as the job's error. */
function asJobError(err: unknown): never {
  throw err instanceof EnvFileError ? new JobError(err.message) : err;
}

/**
 * Write the env file `name` for a deploy, recorded in `wrote` before it is tried.
 *
 * With `keepBackup` (a redeploy, which may have to roll back), the write leaves its sidecar of
 * what the file held beside it, and the deploy's rollback puts that back (see restoreFiles),
 * or drops it once the deploy has passed its checks (see discardBackups). A write that fails
 * has already been undone from that sidecar where it could be, and stays in `wrote` all the
 * same, so the rollback tries again where it could not. Only a refusal is taken out again:
 * an EnvFileError (a link, not a regular file, another hard link, no permission) is decided
 * before a byte is written, and a rollback must not then touch what the deploy never changed.
 *
 * A file the deploy leaves alone because its content is unchanged is never in `wrote`, so a
 * rollback leaves it alone too; any sidecar an earlier interrupted save left for it was
 * settled before the deploy read it (see settleForJob).
 */
async function writeForDeploy(dir: string, name: string, content: string, wrote: string[], keepBackup: boolean): Promise<void> {
  wrote.push(name);
  try {
    await writeEnvFileAsOwner(dir, name, content, { keepBackup });
  } catch (err) {
    // A refusal, a worker that could not start or that did nothing never touched the file, and
    // a write that failed and was put back from its sidecar left it as it was: a rollback must
    // not touch it (with the sidecar gone, it would take it for a backup lost).
    if (err instanceof EnvFileError || err instanceof WorkerUnavailableError || err instanceof WorkerRefusalError || writeWasUndone(err)) {
      wrote.splice(wrote.lastIndexOf(name), 1);
    }
    asJobError(err);
  }
}

/**
 * The env files of the stack folder `dir` that a job uses: `.env`, which Compose reads for
 * interpolation, the files its compose file names under `env_file:`, and `extra` (the names
 * a deploy is about to write, and those its new compose file names).
 */
async function envFilesInUse(dir: string, extra: Iterable<string> = []): Promise<Set<string>> {
  const names = new Set<string>([DEFAULT_ENV_FILE, ...extra]);
  try {
    for (const name of envFilesNamedBy(await Bun.file(join(dir, COMPOSE_FILE)).text(), dir)) names.add(name);
  } catch { /* no compose file: nothing it names */ }
  return names;
}

/**
 * The env files in the stack folder `dir` that a compose text names under `env_file:`; none
 * when it does not parse. Each path is taken as Compose takes it, relative to the project
 * folder and normalised (`././app.env` and `sub/../app.env` are `app.env`), and kept when it
 * lands directly in the folder with an env file's name: what settling needs, which is more
 * than the plain spellings the editor offers (envFileRefs). Anything elsewhere is not a file
 * of the folder's, and a sidecar can only be beside one that is.
 */
function envFilesNamedBy(compose: string, dir: string): string[] {
  let doc: unknown;
  try {
    doc = parse(compose);
  } catch {
    return [];
  }
  const folder = resolve(dir);
  const names = new Set<string>();
  for (const { path } of envFileEntries(doc)) {
    const at = resolve(folder, path);
    if (dirname(at) === folder && isEnvFileName(basename(at))) names.add(basename(at));
  }
  return [...names];
}

/**
 * Put right the env files `names` of the stack folder `dir` before a job reads them, as
 * Compose will: a save that was interrupted (its worker killed, the machine gone) leaves a
 * partly written file, which Compose would otherwise start the stack on. A save that finished
 * and could not remove its sidecar is only cleaned up. Called by a job that holds the stack,
 * so no save is under way; and it fails the job rather than going on, since a file that cannot
 * be put right is not one to start containers from.
 *
 * Only the files the stack uses (see {@link envFilesInUse}): a sidecar beside a name it never
 * reads is not its business, and anyone who may add names to the folder could make one that
 * cannot be settled, and so stop every Start, Update and Redeploy of the stack.
 */
async function settleForJob(dir: string, names: ReadonlySet<string>): Promise<void> {
  try {
    await settleEnvFiles(dir, names);
  } catch (err) {
    throw new JobError(`An env file of this stack was left partly written by a save that was interrupted, and could not be put right: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/**
 * The stack's `.env` as a redeploy starts from it when it sends none: read as the folder's
 * owner (see readEnvFileAsOwner), never with root's rights. What the owner may not read, or
 * a link, is not root's to read for them, and the text goes on to the owner's worker as the
 * new content; so either is `readable: false`, and the deploy leaves `.env` as it is unless
 * it is sent one. A worker that cannot start fails the job, as the writes would.
 */
async function readBaseEnv(ctx: JobContext, dir: string): Promise<{ env: string | null; envReadable: boolean }> {
  try {
    return { env: await readEnvFileAsOwner(dir, DEFAULT_ENV_FILE, MAX_BASE_ENV_BYTES), envReadable: true };
  } catch (err) {
    if (err instanceof WorkerUnavailableError) throw err;
    ctx.log(`${DEFAULT_ENV_FILE} was not read: ${err instanceof Error ? err.message : String(err)}. It is left as it is unless this deploy sends one`);
    return { env: null, envReadable: false };
  }
}

/**
 * Drop the backups a redeploy's writes kept, once it has passed its checks and keeps its new
 * files. One left behind would be taken for an unfinished write and put back before the
 * next change to that file, so a failure is logged for the person to remove it.
 */
async function discardBackups(ctx: JobContext, dir: string, wrote: readonly string[]): Promise<void> {
  for (const name of wrote) {
    try {
      await discardEnvBackupAsOwner(dir, name);
    } catch (err) {
      ctx.log(`Could not remove ${envBackupName(name)}, the backup of ${name} before this deploy; remove it by hand: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * The compose file must parse and define at least one service, and a top-level `name:`, if
 * present, must be the stack's own.
 *
 * Every Compose command here runs with `-p <stack>`, which overrides `name:`. A file naming
 * another project would otherwise be checked, started and cleaned up under different
 * projects depending on who ran Compose, so it is refused instead of quietly renamed.
 */
export function checkComposeText(compose: string, stack?: string): Refusal | null {
  let doc: unknown;
  try {
    doc = parse(compose);
  } catch (err) {
    return { status: 422, error: `The compose file is not valid YAML: ${err instanceof Error ? err.message : String(err)}` };
  }
  const services = (doc as { services?: unknown } | null)?.services;
  if (!services || typeof services !== "object" || Object.keys(services).length === 0) {
    return { status: 422, error: "The compose file defines no services" };
  }
  const named = (doc as { name?: unknown }).name;
  if (stack !== undefined && named !== undefined && named !== null && String(named) !== stack) {
    return { status: 422, error: `The compose file is named "${String(named)}", but the stack is "${stack}". Make them match, or remove the top-level name:.` };
  }
  return null;
}

/**
 * Whether `name` can be installed.
 *
 * Installing over an existing stack used to overwrite its compose file without a word. A
 * name is taken when its stack folder exists (it may hold files the user put there), or
 * when Docker has containers in a project of that name, which may belong to CasaOS or be
 * started by hand. If Docker cannot be asked, the name is not known to be free: 503.
 *
 * Called by the route for a fast answer, and again inside the job, under the stack's claim,
 * because another install of the same name may have finished in between.
 */
export async function checkInstall(req: DeployRequest): Promise<Refusal | null> {
  if (!PROJECT_NAME_RE.test(req.name)) {
    return { status: 422, error: `"${req.name}" cannot be a stack name: use lowercase letters, digits, "-" and "_", starting with a letter or digit.` };
  }
  const bad = checkComposeText(req.compose, req.name) ?? checkEnvFileNames(req);
  if (bad) return bad;
  if (await exists(stackDir(req.name))) {
    return { status: 409, error: `A stack named "${req.name}" already exists. Choose another name, or edit that stack.` };
  }
  const containers = await DockerClient.listProjectContainers(req.name);
  if (!containers.ok) {
    return { status: 503, error: `Could not ask Docker whether "${req.name}" is in use: ${containers.error}` };
  }
  if (containers.data.length > 0) {
    return { status: 409, error: `Docker already has a project named "${req.name}". Choose another name.` };
  }
  return null;
}

/**
 * The extra env files a deploy would write must have names anpan-os writes (see
 * {@link isEnvFileName}), and `.env` must come as `env`, not among them: two values for one
 * file would leave which one wins to the order they are written in.
 */
export function checkEnvFileNames(req: DeployRequest): Refusal | null {
  const names = Object.keys(req.envFiles ?? {});
  if (names.length > MAX_ENV_FILES) return { status: 422, error: `At most ${MAX_ENV_FILES} env files can be written at once` };
  if (names.includes(DEFAULT_ENV_FILE)) return { status: 422, error: "Send .env as env, not among envFiles" };
  const bad = names.find(name => !isEnvFileName(name));
  if (bad !== undefined) {
    return { status: 422, error: `"${bad}" is not an env file name: use a plain name ending in .env (letters, digits, ".", "_", "-")` };
  }
  // On a case-insensitive filesystem (macOS) `app.env` and `APP.env` are one file, and
  // which content it ends up with would again depend on the write order.
  const seen = new Map<string, string>();
  for (const name of names) {
    const other = seen.get(name.toLowerCase());
    if (other !== undefined) {
      return { status: 422, error: `"${other}" and "${name}" differ only in case, which some filesystems treat as one file: send one of them` };
    }
    seen.set(name.toLowerCase(), name);
  }
  return null;
}

/** Whether `name` can be redeployed: only a stack whose compose file anpan-os holds. */
export async function checkRedeploy(req: DeployRequest): Promise<Refusal | null> {
  const bad = checkComposeText(req.compose, req.name) ?? checkEnvFileNames(req);
  if (bad) return bad;
  // Another spelling of the folder, or one that leads out of the compose folder, is not
  // this stack (see hasStackFolder), whatever a lookup through it would find.
  if (!(await hasStackFolder(req.name)) || !(await Bun.file(join(stackDir(req.name), COMPOSE_FILE)).exists())) {
    return { status: 404, error: `Stack "${req.name}" is not managed by anpan-os` };
  }
  return null;
}

/** The start of every Compose command for `name`; see {@link composeCommand}. */
function compose(name: string, dir: string): string[] {
  return composeCommand(docker(), name, dir);
}

/**
 * `docker compose up` for `name`, with --force-recreate when containers came from another file.
 *
 * `onLaunch` runs just before Compose starts, after every check that could still stop it
 * (cancellation included). A caller that must clean up after `up` knows from it that there
 * may be something to clean.
 */
async function composeUp(ctx: JobContext, name: string, dir: string, extra: string[] = [], onLaunch?: () => void): Promise<void> {
  const args = [...compose(name, dir), "up", "-d", ...extra];
  // Containers created from a different compose file keep that file's labels unless
  // recreated, which leaves the project split across two sources.
  if (!extra.includes("--force-recreate") && await DockerClient.hasComposeDrift(name, join(dir, COMPOSE_FILE))) {
    args.push("--force-recreate");
  }
  // ctx.exec checks for cancellation and then spawns, with nothing in between; checking
  // here first means onLaunch only runs when that check will pass.
  ctx.throwIfCancelled();
  onLaunch?.();
  await ctx.exec(args, dir, "docker compose up");
}

/**
 * Validate the files now in `dir` the way Compose will read them, with every variable
 * substituted, and return the resolved configuration.
 */
async function resolveConfig(ctx: JobContext, name: string, dir: string): Promise<unknown> {
  const out = await processRunner.capture([...compose(name, dir), "config", "--format", "json"], { cwd: dir, signal: ctx.signal });
  ctx.throwIfCancelled();
  if (out.code !== 0) {
    const detail = out.stderr.trim().split("\n").slice(-3).join(" ");
    throw new JobError(`Docker Compose rejected the file: ${detail || `exit code ${out.code}`}`);
  }
  try {
    return JSON.parse(out.stdout);
  } catch {
    throw new JobError("Could not read the resolved compose configuration");
  }
}

/**
 * The user and group the stack's files should belong to: the `PUID`/`PGID` Compose gives
 * the services that ask for them, else `[apps]` in config.toml.
 *
 * Compose takes a variable from its own environment before `.env`, and it runs with
 * anpan-os's environment. So a `PUID` anpan-os was started with wins over the stack's
 * `.env`, here as in Compose. References in `.env` are substituted the same way
 * (`PUID=${APP_UID:-2001}`). A value that is not a plain number (empty, say) falls back.
 */
export function ownerFor(env: string, shell: Record<string, string | undefined> = process.env): { puid: number; pgid: number } {
  const fallback = config.appIds;
  const read = (key: string, dflt: number) => {
    const raw = shell[key] ?? resolvedEnvValue(env, key, shell);
    return raw !== null && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : dflt;
  };
  return { puid: read("PUID", fallback.puid), pgid: read("PGID", fallback.pgid) };
}

/**
 * The owner {@link ownerFor} would find from anpan-os's own environment alone: when it sets
 * both `PUID` and `PGID` to plain numbers, Compose takes them over any `.env`, so they hold
 * whatever the file says. Null otherwise.
 */
export function ownerFromShell(shell: Record<string, string | undefined> = process.env): { puid: number; pgid: number } | null {
  const read = (key: string) => {
    const raw = shell[key]?.trim();
    return raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : null;
  };
  const puid = read("PUID");
  const pgid = read("PGID");
  return puid === null || pgid === null ? null : { puid, pgid };
}

/**
 * Create the host folders the stack binds under the app data root, owned by $PUID:$PGID.
 *
 * Docker would create a missing bind source itself, but as root, and an image that drops
 * to $PUID then cannot write to its own config folder. Only folders under the data root are
 * created, and only when the path stays there through every symlink on the way; anywhere
 * else on the host is the user's business. A bind with `create_host_path: false` is left
 * alone, as Compose would leave it.
 *
 * Every folder created is pushed onto `created`, deepest first, as it is made, so a failed
 * install can remove them again even when this throws part way.
 *
 * `owner` null: whose they should be is not known (the stack's `.env` was left unread, so its
 * `PUID`/`PGID` are not known). None is created then, rather than made as root and given to a
 * guessed account, which could open a new data folder to the wrong user. Each is named in the
 * log; Compose then makes them itself, as root, as it would without anpan-os.
 */
async function prepareDataFolders(
  ctx: JobContext, resolved: unknown, owner: { puid: number; pgid: number } | null, created: string[],
): Promise<void> {
  const root = config.appDataRoot;
  const services = (resolved as { services?: Record<string, { volumes?: unknown[] }> } | null)?.services ?? {};
  const sources = new Set<string>();
  for (const svc of Object.values(services)) {
    for (const v of svc?.volumes ?? []) {
      const vol = v as { type?: string; source?: string; bind?: { create_host_path?: boolean } };
      if (vol.type !== "bind" || !vol.source || !vol.source.startsWith(`${root}/`)) continue;
      if (vol.bind?.create_host_path === false) continue;
      sources.add(vol.source);
    }
  }
  const asRoot = process.getuid?.() === 0;
  for (const source of sources) {
    if (await exists(source)) continue;
    // A source with a dot in its last part is most likely a file mount; Docker would make
    // it a folder, so leave it for the user to create.
    if (/\.[A-Za-z0-9]+$/.test(source)) continue;
    try {
      resolveWithin(source, root);
    } catch {
      ctx.log(`Skipped ${source}: it leads outside ${root} through a symlink`);
      continue;
    }
    if (owner === null) {
      ctx.log(`Did not create ${source}: who should own it comes from .env (PUID/PGID), which was not read. `
        + `Create it with the right owner, or redeploy with .env, before the app needs it`);
      continue;
    }
    // The folders this creates: from the source up to the first one that already exists,
    // never above the data root. Only those change owner.
    const missing: string[] = [];
    for (let dir = source; dir.startsWith(`${root}/`) && !(await exists(dir)); dir = dirname(dir)) missing.push(dir);
    // The data root itself may not exist yet on a new machine. It is made, but never
    // recorded: an undo removes the app's folders, not the root they all share.
    await mkdir(root, { recursive: true });
    // Top down, one at a time, so `created` only ever names folders this made.
    for (const dir of [...missing].reverse()) {
      await mkdir(dir);
      created.unshift(dir);
      if (asRoot) await chown(dir, owner.puid, owner.pgid).catch(() => {});
    }
    ctx.log(`Created ${source}${asRoot ? ` (owner ${owner.puid}:${owner.pgid})` : ""}`);
  }
}

/** The metadata a stack row holds, without its key and timestamp: what an undo puts back. */
type RowSnapshot = Omit<NonNullable<Awaited<ReturnType<typeof StackStore.findById>>>, "id" | "updatedAt">;

/** How far an install got, so a failure undoes exactly that. */
interface InstallProgress {
  folder: boolean;
  /** Bind folders under the data root this install made, deepest first. */
  dataDirs: string[];
  /** Whether `claim` wrote the row, and what the row was before (null: there was none). */
  row: { wrote: boolean; before: RowSnapshot | null };
  /** Whether `docker compose up` was launched; set only once nothing can stop it first. */
  up: boolean;
}

/**
 * Install or redeploy a stack: write its files, check them, record the stack, start it.
 *
 * Files are written before checking because Compose must read them from the stack folder
 * (relative paths and `env_file:` resolve there).
 *
 * When something fails:
 * - A redeploy that fails writing or checking its files restores the previous ones. One that
 *   fails later keeps its new files, which passed the checks and are what the user is trying
 *   to make work.
 * - An install undoes everything it did, so pressing Install again works. Otherwise the
 *   folder and row it made would answer "already exists" for a stack that never started.
 */
export async function runDeploy(ctx: JobContext, mode: "install" | "redeploy", req: DeployRequest): Promise<void> {
  const dir = stackDir(req.name);
  const composePath = join(dir, COMPOSE_FILE);

  if (mode === "install") {
    // Again, now that this job holds the name: another install may have finished since the
    // route checked. Refused here before anything is written, so there is nothing to undo.
    const refused = await checkInstall(req);
    if (refused) throw new JobError(refused.error);
  }

  // Before anything of the stack's is read: a file an interrupted save left partly written
  // is put back first, so `previous` (and the rollback built on it) is what the stack really
  // had, and no stale sidecar outlives this deploy for files it leaves unchanged.
  if (mode === "redeploy") await settleForJob(dir, await envFilesInUse(dir, [...envFilesNamedBy(req.compose, dir), ...Object.keys(req.envFiles ?? {})]));

  // The base .env is read only when none is sent: one that is sent is written whatever the
  // file holds (see below), so nothing read from it is needed.
  const previous = mode === "redeploy"
    ? { compose: await readIfExists(composePath), ...(req.env === undefined ? await readBaseEnv(ctx, dir) : { env: null, envReadable: true }) }
    : null;
  // The extra env files as they are, to leave alone those the deploy does not change. Read
  // before anything is written, so a name that is a link is refused with nothing to undo.
  // Only compared here: a rollback puts files back from the backups their writes keep.
  const extras = Object.entries(req.envFiles ?? {});
  const previousExtras = new Map<string, string | null>();
  if (mode === "redeploy") {
    for (const [name] of extras) previousExtras.set(name, await readEnvFile(dir, name).catch(asJobError));
  }
  const done: InstallProgress = { folder: false, dataDirs: [], row: { wrote: false, before: null }, up: false };
  // The host folders this deploy mounts, held until it ends: a restore of another app must
  // not replace them meanwhile, nor this deploy start on folders a restore is replacing.
  let releasePaths = () => {};

  try {
    ctx.step("Writing files");
    if (mode === "install") {
      await mkdir(config.composeFolder, { recursive: true });
      // Not recursive: an existing folder fails here rather than being taken over.
      await mkdir(dir);
      done.folder = true;
    }
    const baseEnv = req.env ?? previous?.env ?? "";
    const { env, added } = withPlatformDefaults(baseEnv, req.compose, req.name);
    // A `.env` the owner cannot read, and none sent: there is nothing to build on, so it stays
    // as it is rather than being written from defaults alone.
    const keepEnv = req.env === undefined && previous !== null && !previous.envReadable;

    let resolved: unknown;
    // The env files this deploy wrote, or tried to, so a failure puts back exactly those.
    const wrote: string[] = [];
    try {
      // Inside the restore boundary: a redeploy whose .env write fails after the compose
      // write must not leave the new, unchecked compose file beside the old .env.
      await Bun.write(composePath, req.compose);
      // An install with nothing to put in .env writes none. A redeploy that sends one always
      // writes it, and so has it checked by this process's own read-back: whether the file
      // already holds it is the owner's worker's word, which is not taken for a write. One that
      // sends none updates the file it read when the platform defaults change it; unchanged,
      // it is left alone (a .env that is a link keeps working, as only a write is refused
      // through one).
      const sent = previous !== null && req.env !== undefined;
      if (sent || (!keepEnv && (env || (previous && previous.env !== null)) && env !== previous?.env)) {
        await writeForDeploy(dir, DEFAULT_ENV_FILE, env, wrote, previous !== null);
        if (added.length > 0) ctx.log(`Added to .env: ${added.join(", ")}`);
      }
      // Before the check: Compose reads every env_file: while resolving the configuration,
      // and refuses a missing one that is required.
      for (const [name, content] of extras) {
        if (previousExtras.get(name) === content) continue;
        await writeForDeploy(dir, name, content, wrote, previous !== null);
        ctx.log(`Wrote ${name}`);
      }

      ctx.step("Checking the compose file");
      resolved = await resolveConfig(ctx, req.name, dir);

      ctx.step("Checking ports");
      const conflicts = await findPortConflicts(publishedPorts(resolved), req.name);
      if (conflicts.length > 0) throw new JobError(`Port conflict: ${describeConflicts(conflicts)}`);

      releasePaths = await holdBindPaths(req.name, mode, resolved);
    } catch (err) {
      if (previous) await restoreFiles(ctx, dir, previous.compose, wrote);
      throw err;
    }
    if (previous) await discardBackups(ctx, dir, wrote);

    // With `.env` kept unread there is no knowing whose its PUID/PGID make the new folders, so
    // none is guessed (see prepareDataFolders) unless anpan-os's own environment sets both,
    // which Compose takes over `.env` too.
    await prepareDataFolders(ctx, resolved, keepEnv ? ownerFromShell() : ownerFor(env), done.dataDirs);

    // The row is written before `up`, with managed set, so the stack is anpan-os's from the
    // moment its containers exist, whatever the home page's poll sees first. The row as it
    // was is kept first: the poll may have made one, and an undo must not delete or keep
    // overwriting what it did not create.
    if (mode === "install") done.row.before = snapshotOf(await StackStore.findById(req.name));
    await StackStore.claim(req.name, req.meta ?? {});
    done.row.wrote = true;
    invalidateOriginCache(req.name);

    ctx.step("Starting containers");
    await composeUp(ctx, req.name, dir, [], () => { done.up = true; });
  } catch (err) {
    if (mode === "install" && done.folder) await undoInstall(ctx, req.name, dir, done);
    throw err;
  } finally {
    releasePaths();
  }
}

/**
 * Put a redeploy's files back as they were before it wrote them: `compose` (null: there was
 * none to put back), and the env files in `wrote`, each from the backup its write kept
 * beside it (see recoverEnvFile, forced): the old content put back in place, or a file the
 * deploy created removed. That is done as the folder's owner, so no old content passes through
 * this process, and it is safe to repeat for a file whose failed write was undone already.
 *
 * Every file is attempted whatever happened to the others, as one that cannot be put back
 * must not leave the rest as the refused deploy wrote them. The failures are logged together
 * at the end; the deploy's own error is what the job fails with.
 */
async function restoreFiles(
  ctx: JobContext,
  dir: string,
  compose: string | null,
  wrote: string[],
): Promise<void> {
  const failures: string[] = [];
  const attempt = async (what: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      failures.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  for (const name of wrote) await attempt(name, () => rollbackEnvFileAsOwner(dir, name));
  if (compose !== null) await attempt(COMPOSE_FILE, () => Bun.write(join(dir, COMPOSE_FILE), compose));

  if (failures.length > 0) {
    ctx.log(`Could not put back every file as it was; check these by hand:`);
    for (const failure of failures) ctx.log(`  ${failure}`);
    return;
  }
  const extras = wrote.filter(name => name !== DEFAULT_ENV_FILE);
  ctx.log(extras.length > 0
    ? `Restored the previous compose and env files (${wrote.join(", ")})`
    : "Restored the previous compose and .env files");
}

/**
 * The host folders a resolved compose configuration bind-mounts, each as written and with
 * links followed as far as it exists: a folder not made yet is named through its nearest
 * existing parent's real path, so a link above it cannot hide that it lies in a folder a
 * restore holds.
 */
async function bindSources(resolved: unknown): Promise<string[]> {
  const services = (resolved as { services?: Record<string, { volumes?: { type?: string; source?: string }[] }> }).services ?? {};
  const out: string[] = [];
  for (const service of Object.values(services)) {
    for (const v of service.volumes ?? []) {
      // Both as written and resolved: a restore holds both forms of its folders, and a link
      // it moves aside changes what one of them means.
      if (v.type === "bind" && v.source) out.push(resolve(v.source), canonicalOf(v.source));
    }
  }
  return out;
}

function snapshotOf(row: Awaited<ReturnType<typeof StackStore.findById>>): RowSnapshot | null {
  if (!row) return null;
  const { id: _id, updatedAt: _at, ...rest } = row;
  return rest;
}

/**
 * Undo a failed install: whatever containers and networks `up` got as far as making, then
 * the stack folder, the empty data folders it made, and its row. Named volumes stay (`down`
 * without -v). `done` says which of those the install reached.
 *
 * The row goes only if this install created it. One that was there before (the stack poll
 * makes rows for what Docker shows) gets its earlier fields and `managed` back.
 *
 * When `down` itself fails, containers may remain, so the folder and row are kept: they
 * are what deleting the stack from the dashboard, or a retry of `down`, needs.
 *
 * Runs even when the job was cancelled, so it does not use the job's own signal. It has a
 * time limit of its own instead: a Docker that hangs must not keep the job running forever.
 */
async function undoInstall(ctx: JobContext, name: string, dir: string, done: InstallProgress): Promise<void> {
  ctx.log("Install failed: removing what it created");
  if (done.up) {
    const code = await processRunner.run([...compose(name, dir), "down", "--remove-orphans"], {
      cwd: dir, signal: AbortSignal.timeout(2 * 60_000), onLine: line => ctx.log(line),
    }).catch(() => -1);
    if (code !== 0) {
      ctx.log(`Could not remove the stack's containers (docker compose down: ${code === -1 ? "did not run" : `exit code ${code}`}). `
        + `Its files are kept: delete "${name}" from the dashboard to clean up.`);
      return;
    }
  }
  await rm(dir, { recursive: true, force: true });
  // Deepest first, and only while empty: a folder something wrote into stays.
  for (const created of done.dataDirs) await rmdir(created).catch(() => {});
  if (done.row.wrote) {
    if (done.row.before) await StackStore.updateMeta(name, done.row.before);
    else await StackStore.delete(name);
    invalidateOriginCache(name);
  }
}

/** Where `name`'s compose file lives: anpan-os's folder, else CasaOS's. */
export async function updatableDir(name: string): Promise<string | null> {
  if (await Bun.file(join(stackDir(name), COMPOSE_FILE)).exists()) return stackDir(name);
  if (await Bun.file(join(CASAOS_APPS_DIR, name, COMPOSE_FILE)).exists()) return join(CASAOS_APPS_DIR, name);
  return null;
}

/**
 * Bring a stack up from its compose file: start what is stopped, and create what `down`
 * removed. `restart` cannot do the second, since it only restarts containers that exist.
 */
export async function runStart(ctx: JobContext, name: string, dir: string): Promise<void> {
  ctx.step(`Starting ${name}`);
  // Compose reads the env files as they are: not one an interrupted save left half-written.
  await settleForJob(dir, await envFilesInUse(dir));
  // The folders it mounts are held while it starts, as a deploy holds them: a restore of
  // another app replacing one of them must not have this app mount it halfway through.
  const release = await holdBindPaths(name, "start", await resolveConfig(ctx, name, dir));
  try {
    await composeUp(ctx, name, dir);
  } finally {
    release();
  }
}

/**
 * Reserve the host folders `resolved` bind-mounts for `stack` (see lib/path-reservations),
 * returning the release; a JobError naming the job in the way when another stack holds one.
 */
async function holdBindPaths(stack: string, what: string, resolved: unknown): Promise<() => void> {
  const reserved = reservePaths(stack, what, await bindSources(resolved));
  if (!reserved.ok) {
    const { stack: other, what: job, path } = reserved.conflict;
    throw new JobError(`${path} is in use by a ${job} of ${other}: try again when it has finished`);
  }
  return reserved.release;
}

/**
 * Pull a stack's images and recreate what changed, then settle its update badge.
 *
 * Settling runs only once both steps succeeded, so a stack whose update failed keeps its
 * badge. It is part of the job rather than left to the page so it happens with the tab
 * closed too. A failure to settle is logged, not thrown: the update itself worked, and
 * the next sweep corrects the badge anyway.
 */
export async function runUpdate(ctx: JobContext, name: string, dir: string): Promise<void> {
  ctx.step(`Pulling images for ${name}`);
  // `up` recreates containers from the env files as they are on disk.
  await settleForJob(dir, await envFilesInUse(dir));
  await ctx.exec([...compose(name, dir), "pull"], dir, "docker compose pull");
  ctx.step(`Restarting ${name} on the new images`);
  await composeUp(ctx, name, dir);
  try {
    const { kept } = await updateChecker.settleAfterUpdate(name, { signal: ctx.signal });
    for (const image of kept) ctx.log(`${image}: still shown as having an update (the image on disk did not change, or Docker could not be asked)`);
  } catch (err) {
    ctx.log(`Could not refresh the update status of ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Update several stacks one after another.
 *
 * A stack that fails, or that another job holds, is reported and skipped; the rest carry on.
 * The job fails at the end if any stack did not update, naming them.
 */
export async function runUpdateAll(ctx: JobContext, stacks: string[]): Promise<void> {
  const failed: string[] = [];
  for (const [i, name] of stacks.entries()) {
    ctx.throwIfCancelled();
    ctx.progress(i, stacks.length);
    const dir = await updatableDir(name);
    if (!dir) {
      ctx.log(`✕ ${name}: no compose file found, skipped`);
      failed.push(name);
      continue;
    }
    let error: string | null = null;
    const ran = await ctx.withStack(name, async () => {
      ctx.logToStack(name, "update");
      try {
        await runUpdate(ctx, name, dir);
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        error = err instanceof Error ? err.message : String(err);
      } finally {
        ctx.logToStack(null);
      }
    });
    if (!ran) error = "another job is working on this stack, skipped";
    if (error) {
      ctx.log(`✕ ${name}: ${error}`);
      failed.push(name);
    } else {
      ctx.log(`✓ ${name} updated`);
    }
  }
  ctx.progress(stacks.length, stacks.length);
  if (failed.length > 0) {
    throw new JobError(`${failed.length} of ${stacks.length} stacks did not update: ${failed.join(", ")}`);
  }
}

/**
 * Services Docker runs for `stack` that `services` does not define.
 *
 * `--remove-orphans` would delete exactly these, so a migration or repair is refused while
 * there are any.
 */
async function orphansOf(stack: string, services: Set<string>): Promise<string[]> {
  const containers = await DockerClient.listProjectContainers(stack);
  if (!containers.ok) throw new JobError(containers.error);
  return [...new Set(
    containers.data
      .map(c => c.Labels?.["com.docker.compose.service"])
      .filter((s): s is string => Boolean(s) && !services.has(s!)),
  )];
}

/** Service names a compose text defines. */
function servicesIn(compose: string): Set<string> {
  const doc = parse(compose) as { services?: Record<string, unknown> } | null;
  return new Set(Object.keys(doc?.services ?? {}));
}

/**
 * Move a CasaOS stack into anpan-os: copy its compose file, record its metadata and
 * recreate its containers from the copy.
 *
 * The orphan check now runs against the source file, before anything is written. It used to
 * run after the copy, so a refused migration still left a managed compose file behind.
 */
export async function runMigrate(ctx: JobContext, name: string, raw: string, sourcePath: string, meta: StackMeta): Promise<void> {
  ctx.step("Checking services");
  const orphans = await orphansOf(name, servicesIn(raw));
  if (orphans.length > 0) {
    throw new JobError(
      `Migration would delete these running services, which ${sourcePath} does not define: `
      + `${orphans.join(", ")}. Merge them into the compose file first.`,
    );
  }

  ctx.step("Copying the compose file");
  const dir = stackDir(name);
  const target = join(dir, COMPOSE_FILE);
  const hadFolder = await exists(dir);
  const before = await readIfExists(target);
  await mkdir(dir, { recursive: true });
  await Bun.write(target, raw);
  ctx.log(`Copied ${sourcePath} → ${target}`);

  // --force-recreate is required: unchanged containers would otherwise keep the labels of
  // the CasaOS file they were created from, leaving the project split across two files.
  ctx.step("Recreating containers from the copy");
  try {
    await composeUp(ctx, name, dir, ["--remove-orphans", "--force-recreate"]);
  } catch (err) {
    await undoMigrate(ctx, name, target, before, hadFolder);
    throw err;
  }

  // Recorded only now that the stack runs from the copy. Marked managed before, a failed
  // migration left the stack running from CasaOS while anpan-os held a copy it preferred
  // for every later update.
  await StackStore.claim(name, meta);
  invalidateOriginCache(name);
}

/**
 * After a failed migration: if no container was recreated from the copy, the stack still
 * runs from CasaOS, so the copy goes (or the file it replaced comes back) and CasaOS stays
 * the source. If some were, the stack is split between the two files and the copy is what
 * Repair needs, so it is kept and the log says so.
 */
async function undoMigrate(ctx: JobContext, name: string, target: string, before: string | null, hadFolder: boolean): Promise<void> {
  const sources = await DockerClient.listProjectComposeSources(name);
  const copy = normalizeComposePath(target);
  const moved = !sources.ok || sources.data.some(c => c.configFiles.map(normalizeComposePath).includes(copy));
  if (moved) {
    ctx.log(`Some containers already run from ${target}. It is kept: use Repair in System Doctor to finish moving the stack.`);
    return;
  }
  if (before !== null) await Bun.write(target, before);
  else if (!hadFolder) await rm(dirname(target), { recursive: true, force: true });
  else await rm(target, { force: true });
  ctx.log("Nothing was recreated from the copy, so it was removed. The stack still runs from CasaOS.");
}

/**
 * Re-anchor a stack on its managed compose file; see the repair route.
 *
 * When the managed file had to be adopted from another location and the orphan check then
 * refuses, the adopted copy is removed again, so a refused repair changes nothing.
 */
export async function runRepair(ctx: JobContext, name: string, adoptExternal = false): Promise<void> {
  ctx.step("Reading compose sources");
  const report = await buildComposeSourceReport(name);
  // The route checked this too, but the stack may have changed since: taking over an
  // external stack needs the caller's consent (?adopt=1) for the stack as it is now.
  if (report.status === "external" && !adoptExternal) {
    throw new JobError(`Stack "${name}" is managed outside anpan-os (${report.foreignPaths.join(", ")}). Repairing would take it over; ask again with adopt to confirm.`);
  }
  if (!report.needsRepair && report.status !== "external") {
    throw new JobError(`Stack "${name}" reports status "${report.status}" and does not need repair.`);
  }
  const adopted = await adoptComposeFile(report);
  if (!adopted.ok) throw new JobError(adopted.error);
  if (adopted.adoptedFrom) ctx.log(`Adopted ${adopted.adoptedFrom} → ${report.expected}`);

  ctx.step("Checking services");
  const orphanCheck = await findOrphanServices(report);
  const refuse = !orphanCheck.ok
    ? orphanCheck.error
    : orphanCheck.orphans.length > 0
      ? `Repair would delete these running services, which are missing from ${report.expected}: `
        + `${orphanCheck.orphans.join(", ")}. Merge them into the managed compose file first.`
      : null;
  if (refuse) {
    if (adopted.adoptedFrom) await rm(report.expected, { force: true });
    throw new JobError(refuse);
  }

  await StackStore.claim(name);
  ctx.step("Recreating containers");
  await composeUp(ctx, name, stackDir(name), ["--remove-orphans", "--force-recreate"]);
}
