/**
 * Rules for naming a file or folder, shared by the rename routes and the Files dialogs so
 * the two cannot disagree. Pure: nothing here touches the filesystem.
 */

/** Longest name most filesystems take, in bytes (NAME_MAX on Linux, 255 UTF-8 bytes on APFS). */
export const MAX_NAME_BYTES = 255;

/**
 * Why `name` cannot be an entry's name, or null when it can: not empty, not "." or "..",
 * no "/" or NUL, and no longer than {@link MAX_NAME_BYTES} bytes. Nothing is trimmed: a name
 * may begin or end in a space, and that is the user's to choose.
 */
export function entryNameProblem(name: string): string | null {
  if (name === "") return "The name is empty";
  if (name === "." || name === "..") return `"${name}" cannot be a name`;
  if (name.includes("/")) return "A name cannot contain /";
  if (name.includes("\0")) return "A name cannot contain a NUL character";
  if (new TextEncoder().encode(name).length > MAX_NAME_BYTES) return `The name is longer than ${MAX_NAME_BYTES} bytes`;
  return null;
}

/**
 * A name split at its extension, the way Explorer selects it for renaming: `stem` is
 * everything before the last ".", `ext` what follows it, without the dot. A folder, a name
 * with no dot, and a dotfile (".bashrc", whose one dot starts it) have no extension.
 * "photo.tar.gz" is "photo.tar" and "gz".
 */
export function splitName(name: string, isDir = false): { stem: string; ext: string } {
  const dot = name.lastIndexOf(".");
  if (isDir || dot <= 0 || dot === name.length - 1) return { stem: name, ext: "" };
  return { stem: name.slice(0, dot), ext: name.slice(dot + 1) };
}

/** One rename of a batch: from one name to another, both full paths. */
export interface RenamePair { from: string; to: string }

/**
 * The order to run a batch of renames in so that none lands on a name another of them has
 * yet to free: a→b with b→c runs b→c first. Renames that go round in a ring (a→b with b→a,
 * or longer) have no such order; they come back as `cycle`, the paths of the first ring
 * found, rather than being run through temporary names behind the user's back.
 *
 * Assumes sources are distinct and targets are distinct (checked before this).
 *
 * @returns The indexes of `pairs` in the order to run them, or the ring that prevents one.
 */
export function renameOrder(pairs: readonly RenamePair[]): { order: number[] } | { cycle: string[] } {
  const bySource = new Map(pairs.map((p, i) => [p.from, i]));
  const order: number[] = [];
  /** 0: not yet placed, 1: being placed (on the current chain), 2: placed. */
  const state = new Array<number>(pairs.length).fill(0);

  for (let start = 0; start < pairs.length; start++) {
    if (state[start] !== 0) continue;
    // Follow the chain from `start`: each rename must wait for the one freeing its target.
    const chain: number[] = [];
    let at: number | undefined = start;
    while (at !== undefined && state[at] === 0) {
      state[at] = 1;
      chain.push(at);
      at = bySource.get(pairs[at]!.to);
    }
    if (at !== undefined && state[at] === 1) {
      // Back on this chain: a ring, from where it was re-entered.
      return { cycle: chain.slice(chain.indexOf(at)).map(i => pairs[i]!.from) };
    }
    // The end of the chain frees its target first, so the chain runs backwards.
    for (const i of chain.reverse()) { state[i] = 2; order.push(i); }
  }
  return { order };
}
