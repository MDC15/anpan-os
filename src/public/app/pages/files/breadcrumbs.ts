/**
 * The address bar's breadcrumbs: a path split into the folders it passes through, and how
 * many of them fit. Pure, so it is tested without a DOM (tests/breadcrumbs.test.ts).
 */

import { normalizePath } from "./helpers";

/** One folder of the path shown in the address bar. */
export interface Crumb {
  /** What the crumb reads: the folder's name, or "/" for the filesystem root. */
  name: string;
  /** The folder's absolute path, normalised: what clicking the crumb opens. */
  path: string;
  /** The folder on screen: shown, but not a link. */
  current: boolean;
  /**
   * Whether clicking it may open the folder: not the current one, and not above the file
   * manager's root (`files.root`), which the server refuses to list.
   */
  navigable: boolean;
}

/** Whether `path` is `root` or lies beneath it. Segment-wise: /data-backup is not in /data. */
export function isWithinRoot(path: string, root: string): boolean {
  const p = normalizePath(path), r = normalizePath(root);
  return r === "/" || p === r || p.startsWith(`${r}/`);
}

/**
 * The text to open for the address bar's field. Typed text is trimmed (a stray space at either
 * end is not part of a path someone means to type), but the field left as it was is the folder's
 * own name, which may end in a space, and must open that folder and not its unspaced sibling.
 */
export function submittedPath(draft: string, currentPath: string): string {
  return draft === currentPath ? draft : draft.trim();
}

/**
 * The crumbs for `path`: the filesystem root, then each folder down to `path` itself.
 *
 * Paths are split on "/" only, with nothing decoded or trimmed, so names with spaces,
 * unicode or a "%" come through as they are. Duplicate and trailing slashes are dropped,
 * the way the store normalises paths before it lists them. An empty path reads as "/".
 *
 * @param root - The file manager's root; crumbs above it are shown but not navigable.
 */
export function pathCrumbs(path: string, root = "/"): Crumb[] {
  // A relative path (a saved bookmark or start folder, which the server resolves from its own
  // working directory) has no ancestors this page can name: drawn from "/", they would be
  // other folders than the one shown. It is shown as it is.
  if (path.trim() !== "" && !path.startsWith("/")) {
    return [{ name: path, path, current: true, navigable: false }];
  }
  // Only a blank path is read as the root: a folder's name may begin or end in a space.
  const clean = normalizePath(path.trim() === "" ? "/" : path);
  const names = clean.split("/").filter(Boolean);
  const paths = ["/", ...names.map((_, i) => `/${names.slice(0, i + 1).join("/")}`)];
  return paths.map((p, i) => {
    const current = i === paths.length - 1;
    return {
      name: i === 0 ? "/" : names[i - 1]!,
      path: p,
      current,
      navigable: !current && isWithinRoot(p, root),
    };
  });
}

/**
 * The index of the first crumb to show when they do not all fit; the ones before it go
 * into the overflow menu ("«"), the way Explorer collapses the start of a long path.
 *
 * The current folder is always shown, even when it alone is wider than the bar (it is then
 * truncated); the others are kept from the end backwards while they fit beside it and the
 * overflow button.
 *
 * @param widths - Each crumb's width, its separator included, in order.
 * @param available - The width the crumbs have.
 * @param overflowWidth - The width of the overflow button, separator included.
 */
export function firstVisibleCrumb(widths: readonly number[], available: number, overflowWidth: number): number {
  const total = widths.reduce((sum, w) => sum + w, 0);
  if (widths.length === 0 || total <= available) return 0;
  let used = overflowWidth + widths[widths.length - 1]!;
  let first = widths.length - 1;
  // Index 0 is never reached here: with every crumb shown, they would all have fitted.
  while (first > 1 && used + widths[first - 1]! <= available) {
    used += widths[first - 1]!;
    first--;
  }
  return first;
}
