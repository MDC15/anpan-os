/**
 * Renaming entries for the file manager, one or a batch, without replacing anything.
 *
 * Plain rename() replaces a file at the destination (and an empty folder), so a name the
 * dialog checked a moment earlier could still be overwritten by one put there in between.
 * Each rename here refuses an existing destination instead: in one step where the kernel
 * can (renameat2 with RENAME_NOREPLACE), else with a check just before.
 *
 * A batch is checked in full before anything is renamed, then runs one rename at a time. If
 * one fails while they run, the ones done are renamed back where possible, and the report
 * says what became of each: a rename back can fail too (its old name taken meanwhile, say),
 * and is then reported as still renamed. The report lives in memory only, so a service
 * stopped part-way through a batch does not resume or undo it after a restart.
 */
import { lstat, readdir, rename } from "node:fs/promises";
import { constants } from "node:os";
import { basename, dirname, join } from "node:path";
import { entryNameProblem, renameOrder, type RenamePair } from "./entry-names";
import { renameNoReplace as kernelRenameNoReplace } from "./rename-noreplace";

/** Most renames one batch may hold: a bound on the work one request can ask for. */
export const MAX_BATCH_RENAMES = 10_000;

/**
 * renameNoReplace's failures carry the raw errno number; given its name as `code` here, they
 * read like any other filesystem error (ENOENT and so on) to the callers.
 */
function withErrnoCode(err: unknown): unknown {
  const errno = (err as { errno?: number } | null)?.errno;
  if (typeof errno !== "number" || (err as { code?: string }).code) return err;
  const code = Object.entries(constants.errno).find(([, n]) => n === errno)?.[0];
  return code ? Object.assign(err as object, { code }) : err;
}

/** Whether two lstat answers are the same entry. */
function sameEntry(a: { dev: number; ino: number }, b: { dev: number; ino: number }): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * Whether `a` and `b` are two spellings of one directory entry, on a filesystem that ignores
 * case (APFS, exFAT): "photo.JPG" and "photo.jpg". Renaming one to the other is then a
 * case-only rename of the entry itself, although the destination "exists".
 *
 * The same inode is not enough: on a filesystem that keeps case, "photo.JPG" and "photo.jpg"
 * can be two hard links to one file, and rename() between them does nothing and reports
 * success. So the folder is listed as well: one entry is listed under one spelling only,
 * two links under both.
 */
/** Whether `a` and `b` are different spellings that are equal apart from case (as far as toLowerCase tells). */
function differOnlyInCase(a: string, b: string): boolean {
  return a !== b && a.toLowerCase() === b.toLowerCase();
}

async function isCaseAlias(a: string, b: string): Promise<boolean> {
  if (!differOnlyInCase(a, b) || dirname(a) !== dirname(b)) return false;
  const [sa, sb] = await Promise.all([renameFs.lstat(a).catch(() => null), renameFs.lstat(b).catch(() => null)]);
  if (!sa || !sb || !sameEntry(sa, sb)) return false;
  const names = await renameFs.readdir(dirname(a)).catch(() => null);
  if (!names) return false;
  return !(names.includes(basename(a)) && names.includes(basename(b)));
}

/** `name` with the case of each letter swapped ("Photo" → "pHOTO"); itself when it has no cased letters. */
function swapCase(name: string): string {
  return [...name].map(c => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join("");
}

/**
 * Whether `folder` ignores case in names, found from an entry of it with cased letters: the
 * same entry under its name with the case swapped means it does. A folder with no such entry
 * is taken to keep case: a clash missed that way is still refused by the rename itself when
 * it runs, and the renames done are put back.
 */
async function folderIgnoresCase(folder: string): Promise<boolean> {
  const names = await renameFs.readdir(folder).catch(() => [] as string[]);
  // A Set, not names.includes: a folder of case pairs (photo.jpg beside PHOTO.JPG) would make
  // the scan quadratic in its size, on the request's own event loop.
  const listed = new Set(names);
  // Only a name isCaseAlias can test: "ß" swaps to "SS" and "ς" to "Σ", which toLowerCase
  // does not bring back, and would read a folder that ignores case as one that keeps it.
  const probe = names.find(n => differOnlyInCase(n, swapCase(n)) && !listed.has(swapCase(n)));
  if (probe === undefined) return false;
  return isCaseAlias(join(folder, probe), join(folder, swapCase(probe)));
}

/** Whether something is at `path` (a link counts, whatever it points to). */
function exists(path: string): Promise<boolean> {
  return renameFs.lstat(path).then(() => true, () => false);
}

/**
 * The filesystem steps a rename takes, an object so tests can stand in for them (a rename
 * that fails half-way through a batch, say).
 */
export const renameFs = {
  lstat:   (path: string) => lstat(path),
  readdir: (path: string) => readdir(path),

  /**
   * Rename `from` to `to` unless something is at `to`: "exists" leaves both untouched.
   * Other failures throw.
   */
  async renameNoReplace(from: string, to: string): Promise<"renamed" | "exists"> {
    let atomic: ReturnType<typeof kernelRenameNoReplace>;
    try {
      atomic = kernelRenameNoReplace(from, to);
    } catch (err) {
      throw withErrnoCode(err);
    }
    if (atomic === "renamed") return atomic;
    if (atomic === "exists") {
      if (!(await isCaseAlias(from, to))) return "exists";
      await rename(from, to);
      return "renamed";
    }
    // No RENAME_NOREPLACE here (macOS, some network mounts): checked just before instead,
    // which leaves a moment in which a new entry at `to` would be replaced.
    if (await exists(to) && !(await isCaseAlias(from, to))) return "exists";
    await rename(from, to);
    return "renamed";
  },
};

/** Why a rename failed, in words for the user. */
function failureText(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT") return "it no longer exists";
  if (code === "EACCES" || code === "EPERM") return "permission denied";
  if (code === "EBUSY") return "it is in use";
  if (code === "EXDEV") return "it is on another device";
  return err instanceof Error ? err.message : String(err);
}

/** A batch refused before anything was renamed: the HTTP status and why. */
export interface BatchRefusal { status: 400 | 403 | 404 | 409; error: string }

/** A batch checked and ready to run: its renames as guarded paths, and the order to run them. */
export interface BatchPlan { pairs: RenamePair[]; order: number[] }

/**
 * Check a batch before anything is renamed. Every source is guarded as an entry (a link is
 * renamed, not followed), every new name must be a valid one, all of them in one folder and
 * staying in it, no source or new name twice, no ring of renames (a→b with b→a), every
 * source still there, and no new name taken by an entry that is not itself renamed away.
 *
 * @param guard - Resolves a path acted on as an entry and throws when it is outside the root.
 */
export async function planRenameBatch(raw: readonly RenamePair[], guard: (path: string) => string): Promise<BatchPlan | BatchRefusal> {
  if (raw.length === 0) return { status: 400, error: "Nothing to rename" };
  if (raw.length > MAX_BATCH_RENAMES) return { status: 400, error: `At most ${MAX_BATCH_RENAMES} entries can be renamed at once` };

  const pairs: RenamePair[] = [];
  for (const r of raw) {
    // A NUL would end the path where the kernel reads it, renaming another entry than named.
    if (r.from.includes("\0") || r.to.includes("\0")) return { status: 400, error: "A path cannot contain a NUL character" };
    // The new name as sent, before resolving: "dir/.." would otherwise resolve to another folder.
    const name = r.to.slice(r.to.lastIndexOf("/") + 1);
    const problem = entryNameProblem(name);
    if (problem) return { status: 400, error: `"${name}": ${problem}` };
    try {
      pairs.push({ from: guard(r.from), to: guard(r.to) });
    } catch {
      return { status: 403, error: "Access denied" };
    }
  }

  const folder = dirname(pairs[0]!.from);
  if (pairs.some(p => dirname(p.from) !== folder || dirname(p.to) !== folder)) {
    return { status: 400, error: "Every entry must be in the same folder, and stay in it" };
  }
  // In a folder that ignores case, "Photo" and "photo" are one name: two renames to them
  // would clash only when the second runs, after the first is done.
  const ignoresCase = await folderIgnoresCase(folder);
  const nameKey = (path: string) => (ignoresCase ? path.toLowerCase() : path);
  const sources = new Set<string>();
  const targets = new Set<string>();
  for (const p of pairs) {
    if (p.from === p.to) return { status: 400, error: `"${basename(p.from)}" keeps its name` };
    // Under the folder's rule too: in one that ignores case, "A" and "a" are one entry.
    if (sources.has(nameKey(p.from))) return { status: 400, error: `"${basename(p.from)}" is listed twice` };
    if (targets.has(nameKey(p.to))) return { status: 400, error: `Two entries would be named "${basename(p.to)}"` };
    sources.add(nameKey(p.from));
    targets.add(nameKey(p.to));
  }

  for (const p of pairs) {
    if (!(await exists(p.from))) return { status: 404, error: `"${basename(p.from)}" no longer exists` };
  }

  /**
   * Each new name that is an entry of the batch under another spelling (on a filesystem that
   * ignores case, "b" is source "B"), by the source it is: that name is freed by the source's
   * own rename, so the order must run that one first, as for an exact match.
   */
  const ownerOf = new Map<string, string>();
  const exactSources = new Set(pairs.map(p => p.from));
  /** The sources by their name in lower case: the only ones a name may be another spelling of. */
  const byFoldedName = new Map<string, string[]>();
  for (const { from } of pairs) {
    const key = from.toLowerCase();
    const group = byFoldedName.get(key);
    if (group) group.push(from);
    else byFoldedName.set(key, [from]);
  }
  for (const p of pairs) {
    if (exactSources.has(p.to) || !(await exists(p.to))) continue;
    let owner: string | undefined;
    // Only sources equal to it apart from case can be it: looked up, not scanned, so a large
    // batch does not test every source against every name.
    for (const from of byFoldedName.get(p.to.toLowerCase()) ?? []) {
      if (await isCaseAlias(from, p.to)) { owner = from; break; }
    }
    if (owner === undefined) return { status: 409, error: `"${basename(p.to)}" already exists` };
    // Its own entry under another case is a case-only rename, which depends on nothing.
    if (owner !== p.from) ownerOf.set(p.to, owner);
  }

  const planned = renameOrder(pairs.map(p => ({ from: p.from, to: ownerOf.get(p.to) ?? p.to })));
  if ("cycle" in planned) {
    const names = planned.cycle.map(p => `"${basename(p)}"`).join(", ");
    return { status: 409, error: `${names} would swap names. Rename one of them to another name first.` };
  }
  return { pairs, order: planned.order };
}

/** What became of one rename of a batch. */
export interface BatchItemResult {
  from: string;
  to:   string;
  /**
   * "renamed"; "failed" (the one that stopped the batch); "undone" (renamed, then put back
   * when a later one failed); "skipped" (not reached).
   */
  status: "renamed" | "failed" | "undone" | "skipped";
  /** Why it failed, or why it could not be put back (its status then stays "renamed"). */
  error?: string;
}

/** How a batch ended. On failure `error` names the rename that stopped it. */
export type BatchOutcome =
  | { ok: true; results: BatchItemResult[] }
  | { ok: false; error: string; results: BatchItemResult[]; rolledBack: boolean };

/**
 * Run a checked batch: one rename at a time in the planned order, none replacing anything.
 * When one fails, the ones done are renamed back, newest first, and the batch reports which
 * stopped it. Results are in the order the renames were given.
 */
export async function runRenameBatch(plan: BatchPlan, fs = renameFs): Promise<BatchOutcome> {
  const results: BatchItemResult[] = plan.pairs.map(p => ({ ...p, status: "skipped" }));
  const done: number[] = [];
  for (const i of plan.order) {
    const p = plan.pairs[i]!;
    let failure: string | null = null;
    try {
      if (await fs.renameNoReplace(p.from, p.to) === "exists") failure = `"${basename(p.to)}" already exists`;
    } catch (err) {
      failure = `"${basename(p.from)}" could not be renamed: ${failureText(err)}`;
    }
    if (failure === null) {
      results[i]!.status = "renamed";
      done.push(i);
      continue;
    }
    results[i] = { ...results[i]!, status: "failed", error: failure };

    let rolledBack = true;
    for (const j of done.reverse()) {
      const d = plan.pairs[j]!;
      try {
        if (await fs.renameNoReplace(d.to, d.from) === "exists") throw new Error(`"${basename(d.from)}" was taken meanwhile`);
        results[j]!.status = "undone";
      } catch (err) {
        rolledBack = false;
        results[j]!.error = `could not be renamed back: ${failureText(err)}`;
      }
    }
    const tail = rolledBack
      ? "Nothing was renamed."
      : "Some renames could not be undone; see the list.";
    return { ok: false, error: `${failure}. ${tail}`, results, rolledBack };
  }
  return { ok: true, results };
}
