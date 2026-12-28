/**
 * The batch rename rules and their preview: what each selected entry would be called, and
 * whether that name can be used. Pure, so it is tested without a DOM
 * (tests/batch-rename.test.ts); the dialog only renders what this works out.
 */
import { entryNameProblem, renameOrder, splitName } from "../../../../lib/entry-names";

/** Letter case to give the name. "title" capitalises the first letter of each word. */
export type CaseRule = "unchanged" | "lower" | "upper" | "title";

/** What happens to the extension: kept, replaced by `extension.value`, or lower-cased. */
export type ExtensionRule = "keep" | "change" | "lower";

/** Every rule of the batch rename dialog. They combine; see {@link applyRules} for the order. */
export interface BatchRenameRules {
  find:          string;
  replace:       string;
  /** `find` is a regular expression; `replace` may then use $1, $& and the like. */
  regex:         boolean;
  caseSensitive: boolean;
  /** Replace every match, not only the first. */
  replaceAll:    boolean;
  prefix:        string;
  suffix:        string;
  numbering: {
    enabled:   boolean;
    start:     number;
    step:      number;
    /** Digits to pad the number to with zeros; 0 or 1 for none. */
    pad:       number;
    position:  "prefix" | "suffix";
    /** Between the number and the name. */
    separator: string;
  };
  case:      CaseRule;
  extension: { mode: ExtensionRule; value: string };
}

/** The rules as the dialog opens: none of them changes anything. */
export const NO_RULES: BatchRenameRules = {
  find: "", replace: "", regex: false, caseSensitive: false, replaceAll: true,
  prefix: "", suffix: "",
  numbering: { enabled: false, start: 1, step: 1, pad: 2, position: "prefix", separator: " " },
  case: "unchanged",
  extension: { mode: "keep", value: "" },
};

/** An entry to rename, as far as the rules need it. */
export interface RenameSource { name: string; path: string; isDir: boolean }

/** One row of the preview. */
export interface PreviewRow<T extends RenameSource = RenameSource> {
  source:  T;
  newName: string;
  /** "rename": will be renamed; "unchanged": skipped; "invalid": blocks Save, see `reason`. */
  status:  "rename" | "unchanged" | "invalid";
  reason?: string;
}

/** The preview: a row per entry, and why the rules themselves cannot apply (a bad pattern). */
export interface Preview<T extends RenameSource = RenameSource> {
  rows:  PreviewRow<T>[];
  /** Set when the find pattern is not a valid regular expression; every row is then unchanged. */
  error: string | null;
  /** How many rows will be renamed. */
  renames: number;
  /** Whether Save may run: something to rename and no invalid row. */
  canSave: boolean;
}

/** `n` written with at least `pad` digits, the minus sign before the zeros. */
export function padNumber(n: number, pad: number): string {
  const digits = String(Math.abs(Math.trunc(n))).padStart(Math.max(0, Math.trunc(pad)), "0");
  return n < 0 ? `-${digits}` : digits;
}

/**
 * "the quick-brown fox" as "The Quick-Brown Fox": the first letter of each word upper-cased.
 * A combining mark (an accent typed as its own character) is part of the word it follows.
 */
export function titleCase(text: string): string {
  return text.toLocaleLowerCase().replace(/(^|[^\p{L}\p{M}\p{N}'’])(\p{L})/gu, (_, before: string, letter: string) => before + letter.toLocaleUpperCase());
}

/** The find pattern as a RegExp, or the reason it is not one. */
export function findPattern(rules: BatchRenameRules): RegExp | string | null {
  if (rules.find === "") return null;
  const flags = `${rules.replaceAll ? "g" : ""}${rules.caseSensitive ? "" : "i"}`;
  if (!rules.regex) return new RegExp(rules.find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
  try {
    return new RegExp(rules.find, flags);
  } catch (e) {
    return `Invalid pattern: ${e instanceof Error ? e.message : String(e)}`;
  }
}

function changeCase(text: string, rule: CaseRule): string {
  switch (rule) {
    case "lower": return text.toLocaleLowerCase();
    case "upper": return text.toLocaleUpperCase();
    case "title": return titleCase(text);
    default:      return text;
  }
}

/**
 * The new name of `source`, the `index`th entry of the batch. The rules apply to the name
 * without its extension, in this order: find and replace, case, prefix and suffix, then the
 * number. The extension is then kept, replaced or lower-cased; a folder has none, and the
 * extension rule leaves it alone.
 *
 * @param pattern - findPattern's answer for the same rules (a RegExp, or null for no find).
 */
export function applyRules(source: RenameSource, index: number, rules: BatchRenameRules, pattern: RegExp | null): string {
  const { stem: oldStem, ext: oldExt } = splitName(source.name, source.isDir);
  let stem = oldStem;
  if (pattern) {
    pattern.lastIndex = 0;
    // Plain text is replaced as written: a "$" in it is not a reference to a match.
    stem = rules.regex ? stem.replace(pattern, rules.replace) : stem.replace(pattern, () => rules.replace);
  }
  stem = changeCase(stem, rules.case);
  stem = `${rules.prefix}${stem}${rules.suffix}`;
  const num = rules.numbering;
  if (num.enabled) {
    const value = padNumber(num.start + index * num.step, num.pad);
    stem = num.position === "prefix" ? `${value}${num.separator}${stem}` : `${stem}${num.separator}${value}`;
  }

  if (source.isDir) return stem;
  let ext = oldExt;
  if (rules.extension.mode === "change") ext = rules.extension.value.replace(/^\.+/, "");
  else if (rules.extension.mode === "lower") ext = ext.toLocaleLowerCase();
  return ext === "" ? stem : `${stem}.${ext}`;
}

/** The parent folder of `path`, as written ("/" for an entry at the top). */
function folderOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i <= 0 ? "/" : path.slice(0, i);
}

/** `name` in `folder`. */
export function joinName(folder: string, name: string): string {
  return folder.endsWith("/") ? `${folder}${name}` : `${folder}/${name}`;
}

/**
 * The preview of renaming `sources` (in that order, which numbering follows) with `rules`,
 * in a folder whose entries are named `folderNames`. A row is invalid when its new name is
 * not a valid name, when another row would take the same name, when an entry of the folder
 * that is not itself being renamed already has it, or when it would swap names with other
 * rows (a→b with b→a, which the server refuses). A row whose name does not change is skipped.
 */
export function previewBatchRename<T extends RenameSource>(sources: readonly T[], rules: BatchRenameRules, folderNames: Iterable<string>): Preview<T> {
  const pattern = findPattern(rules);
  if (typeof pattern === "string") {
    const rows: PreviewRow<T>[] = sources.map(source => ({ source, newName: source.name, status: "unchanged" }));
    return { rows, error: pattern, renames: 0, canSave: false };
  }

  const rows: PreviewRow<T>[] = sources.map((source, i) => {
    const newName = applyRules(source, i, rules, pattern);
    if (newName === source.name) return { source, newName, status: "unchanged" };
    const problem = entryNameProblem(newName);
    return problem ? { source, newName, status: "invalid", reason: problem } : { source, newName, status: "rename" };
  });

  // Names freed by this batch: those of the rows that are renamed (or meant to be).
  const leaving = new Set(rows.filter(r => r.status !== "unchanged").map(r => r.source.name));
  const staying = new Set([...folderNames].filter(name => !leaving.has(name)));
  const wanted = new Map<string, number>();
  for (const r of rows) if (r.status !== "unchanged") wanted.set(r.newName, (wanted.get(r.newName) ?? 0) + 1);

  for (const r of rows) {
    if (r.status !== "rename") continue;
    if ((wanted.get(r.newName) ?? 0) > 1) Object.assign(r, { status: "invalid", reason: "Another entry in this batch gets the same name" });
    else if (staying.has(r.newName)) Object.assign(r, { status: "invalid", reason: "An entry with this name already exists" });
  }

  // Rings (a→b, b→a) cannot be renamed one by one; marked here as the server would refuse them.
  const renaming = rows.filter(r => r.status === "rename");
  for (;;) {
    const pairs = renaming.filter(r => r.status === "rename").map(r => {
      const folder = folderOf(r.source.path);
      return { from: r.source.path, to: joinName(folder, r.newName) };
    });
    const order = renameOrder(pairs);
    if (!("cycle" in order)) break;
    const ring = new Set(order.cycle);
    for (const r of renaming) {
      if (ring.has(r.source.path)) Object.assign(r, { status: "invalid", reason: "Swaps names with another entry: rename one of them to another name first" });
    }
  }

  const renames = rows.filter(r => r.status === "rename").length;
  const invalid = rows.some(r => r.status === "invalid");
  return { rows, error: null, renames, canSave: renames > 0 && !invalid };
}

/**
 * Why `newName` cannot be the new name of `entry` in a folder holding `folderNames`, or null
 * when it can. The same name as now is no problem: saving it just closes the dialog.
 */
export function renameProblem(entry: { name: string }, newName: string, folderNames: Iterable<string>): string | null {
  if (newName === entry.name) return null;
  const problem = entryNameProblem(newName);
  if (problem) return problem;
  for (const name of folderNames) if (name === newName) return "An entry with this name already exists";
  return null;
}

/**
 * The part of a name the rename field selects when it opens, as [start, end]: the name
 * without its extension, so typing replaces it and keeps ".jpg"; the whole name for a folder
 * or a name with no extension.
 */
export function initialSelection(name: string, isDir: boolean): [number, number] {
  return [0, splitName(name, isDir).stem.length];
}

/**
 * The names a rename of `targets` is checked against: every entry of the folder on screen,
 * dotfiles included, when that is the targets' folder. Null when the page shows another
 * folder: its names say nothing about the targets' folder, and the dialog closes instead.
 */
export function renameFolderNames(
  targets: readonly { path: string }[],
  currentPath: string,
  entries: readonly { name: string }[],
): string[] | null {
  const first = targets[0];
  if (!first) return null;
  const i = first.path.lastIndexOf("/");
  const folder = i <= 0 ? "/" : first.path.slice(0, i);
  return folder === currentPath ? entries.map(e => e.name) : null;
}


/** The narrowest and widest a preview column may be dragged to, in CSS pixels. */
export const PREVIEW_COLUMN_MIN = 80;
export const PREVIEW_COLUMN_MAX = 1600;

/** `width` kept within what a preview column may be. */
export function clampColumnWidth(width: number): number {
  return Math.round(Math.min(PREVIEW_COLUMN_MAX, Math.max(PREVIEW_COLUMN_MIN, width)));
}

/**
 * A preview column's starting width, in CSS pixels: wide enough for its longest name in the
 * monospace font (about 8.5 px a character at 14 px, plus the cell's gap), between 140 and 560,
 * so a long name starts in full without one column taking the whole dialog. The user can drag it
 * wider, and the table scrolls sideways.
 */
export function initialColumnWidth(names: Iterable<string>): number {
  let longest = 0;
  for (const name of names) longest = Math.max(longest, [...name].length);
  return Math.round(Math.min(560, Math.max(140, longest * 8.5 + 24)));
}
