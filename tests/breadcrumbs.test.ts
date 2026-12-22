import { describe, expect, test } from "bun:test";
import { firstVisibleCrumb, isWithinRoot, pathCrumbs, submittedPath } from "../src/public/app/pages/files/breadcrumbs";
import { parentPath } from "../src/public/app/pages/files/helpers";

/** The crumbs' paths, in order. */
const paths = (path: string, root?: string) => pathCrumbs(path, root).map(c => c.path);
/** The crumbs' names, in order. */
const names = (path: string, root?: string) => pathCrumbs(path, root).map(c => c.name);

describe("names with spaces at an edge", () => {
  test("a folder named with a trailing space keeps it in its crumb and in its path", () => {
    const crumbs = pathCrumbs("/srv/team ", "/");
    expect(crumbs.at(-1)).toMatchObject({ name: "team ", path: "/srv/team ", current: true });
    expect(pathCrumbs("/srv/team /child", "/")[2]).toMatchObject({ name: "team ", path: "/srv/team " });
  });

  test("an empty or blank path still reads as the root", () => {
    expect(pathCrumbs("", "/").map(c => c.name)).toEqual(["/"]);
    expect(pathCrumbs("   ", "/").map(c => c.name)).toEqual(["/"]);
  });

  test("typed text is trimmed, but the field left as it was is the folder's exact name", () => {
    expect(submittedPath("  /srv/data  ", "/srv/team ")).toBe("/srv/data");
    expect(submittedPath("/srv/team ", "/srv/team ")).toBe("/srv/team ");
    expect(submittedPath("/srv/team ", "/srv/other")).toBe("/srv/team");
  });
});

describe("a relative current path", () => {
  test("is shown as it is, with no ancestors to click: the server resolves it from its own directory, so \"/srv\" would be another folder", () => {
    const crumbs = pathCrumbs("srv/team", "/");
    expect(crumbs).toEqual([{ name: "srv/team", path: "srv/team", current: true, navigable: false }]);
  });
});

describe("dot segments", () => {
  test("a path typed with .. has the crumbs of the folder it opens, and Up goes to its parent", () => {
    const crumbs = pathCrumbs("/DATA/media/..", "/DATA");
    expect(crumbs.map(c => c.name)).toEqual(["/", "DATA"]);
    expect(crumbs.at(-1)?.current).toBe(true);
    expect(parentPath("/DATA/media/..")).toBe("/");
  });
});

describe("a path becomes the folders it passes through", () => {
  test("the root, then each folder down to the current one", () => {
    expect(names("/home/decky/Music")).toEqual(["/", "home", "decky", "Music"]);
    expect(paths("/home/decky/Music")).toEqual(["/", "/home", "/home/decky", "/home/decky/Music"]);
  });

  test("/ itself is a single crumb, the current one", () => {
    expect(pathCrumbs("/")).toEqual([{ name: "/", path: "/", current: true, navigable: false }]);
  });

  test("an empty or blank path reads as /", () => {
    expect(paths("")).toEqual(["/"]);
    expect(paths("   ")).toEqual(["/"]);
  });

  test("trailing and duplicate slashes are dropped", () => {
    expect(paths("/srv//media/")).toEqual(["/", "/srv", "/srv/media"]);
    expect(names("//srv///media//")).toEqual(["/", "srv", "media"]);
  });

  test("names with spaces, unicode and percent signs come through as they are", () => {
    expect(names("/DATA/My Music/日本語 ♪/100% done")).toEqual(["/", "DATA", "My Music", "日本語 ♪", "100% done"]);
    expect(paths("/DATA/My Music/日本語 ♪").at(-1)).toBe("/DATA/My Music/日本語 ♪");
  });

  test("only the last crumb is current, and it is not a link", () => {
    const crumbs = pathCrumbs("/a/b/c");
    expect(crumbs.map(c => c.current)).toEqual([false, false, false, true]);
    expect(crumbs.map(c => c.navigable)).toEqual([true, true, true, false]);
  });
});

describe("folders above the file manager's root are not navigable", () => {
  test("with root /DATA, / is shown but not a link; /DATA and below are", () => {
    const crumbs = pathCrumbs("/DATA/media/films", "/DATA");
    expect(crumbs.map(c => c.navigable)).toEqual([false, true, true, false]);
  });

  test("a root given with a trailing slash means the same folder", () => {
    expect(pathCrumbs("/DATA/media", "/DATA/").map(c => c.navigable)).toEqual([false, true, false]);
  });

  test("the root is matched segment-wise: /DATA-backup is not inside /DATA", () => {
    expect(isWithinRoot("/DATA-backup", "/DATA")).toBe(false);
    expect(isWithinRoot("/DATA", "/DATA")).toBe(true);
    expect(isWithinRoot("/DATA/x", "/DATA")).toBe(true);
    expect(isWithinRoot("/", "/DATA")).toBe(false);
    expect(isWithinRoot("/anything", "/")).toBe(true);
  });
});

describe("a long path collapses from the start", () => {
  test("everything shown when it fits", () => {
    expect(firstVisibleCrumb([20, 60, 60], 140, 30)).toBe(0);
    expect(firstVisibleCrumb([20, 60, 60], 500, 30)).toBe(0);
  });

  test("leading crumbs go to the overflow menu, the button's width counted", () => {
    // 20+60+60+60 = 200 > 170. With the button (30): 30+60+60 = 150 fits, one more does not.
    expect(firstVisibleCrumb([20, 60, 60, 60], 170, 30)).toBe(2);
  });

  test("the current folder stays even when it alone is wider than the bar", () => {
    expect(firstVisibleCrumb([20, 60, 400], 100, 30)).toBe(2);
  });

  test("the button's width is what decides how many folders stay beside it", () => {
    // 20+60+60 = 140 > 139: not all fit. Button + both folders = 150 > 139: one folder left.
    expect(firstVisibleCrumb([20, 60, 60], 139, 30)).toBe(2);
    // A wide first crumb (40): 160 > 150 does not fit, button + both folders = 150 does,
    // so only the first crumb is collapsed.
    expect(firstVisibleCrumb([40, 60, 60], 150, 30)).toBe(1);
  });

  test("no crumbs, nothing to collapse", () => {
    expect(firstVisibleCrumb([], 100, 30)).toBe(0);
  });
});
