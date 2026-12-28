import { test, expect, describe, afterAll } from "bun:test";
import { clickIntent, rangeSelection } from "../src/public/app/pages/files/helpers";
import type { FileEntry } from "../src/public/app/pages/files/types";

/**
 * A click on an entry in Files selects it, as in Explorer and Finder; a double-click (or a
 * tap on a touch screen, where a double tap is no gesture) opens it.
 */
describe("clickIntent", () => {
  const click = (mods: Partial<{ ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }>, pointerType?: string) =>
    ({ ctrlKey: false, metaKey: false, shiftKey: false, ...mods, pointerType });

  test("a plain mouse or pen click selects", () => {
    expect(clickIntent(click({}, "mouse"), false)).toBe("select");
    expect(clickIntent(click({}, "pen"), false)).toBe("select");
    // A fine-pointer device whose browser does not say what clicked.
    expect(clickIntent(click({}), false)).toBe("select");
  });

  test("a tap opens; with no pointer type, a coarse pointer counts as touch", () => {
    expect(clickIntent(click({}, "touch"), false)).toBe("open");
    expect(clickIntent(click({}, ""), true)).toBe("open");
    expect(clickIntent(click({}), true)).toBe("open");
    // A mouse on a touch laptop still selects.
    expect(clickIntent(click({}, "mouse"), true)).toBe("select");
  });

  test("Ctrl or Cmd toggles, Shift selects a range, both add the range, whatever clicked", () => {
    expect(clickIntent(click({ ctrlKey: true }, "mouse"), false)).toBe("toggle");
    expect(clickIntent(click({ metaKey: true }, "touch"), true)).toBe("toggle");
    expect(clickIntent(click({ shiftKey: true }, "mouse"), false)).toBe("range");
    expect(clickIntent(click({ shiftKey: true, ctrlKey: true }, "mouse"), false)).toBe("range-add");
    expect(clickIntent(click({ shiftKey: true, metaKey: true }), false)).toBe("range-add");
  });
});

describe("rangeSelection", () => {
  const shown = ["a", "b", "c", "d", "e"].map(n => ({ path: `/d/${n}` }));
  const names = (set: Set<string>) => [...set].map(p => p.slice(3)).sort();

  test("from the anchor to the clicked entry, either way, in the order shown", () => {
    expect(names(rangeSelection(shown, "/d/b", "/d/d", new Set(["/d/e"]), false))).toEqual(["b", "c", "d"]);
    expect(names(rangeSelection(shown, "/d/d", "/d/a", new Set(), false))).toEqual(["a", "b", "c", "d"]);
  });

  test("Ctrl+Shift adds the range to what is checked", () => {
    expect(names(rangeSelection(shown, "/d/b", "/d/c", new Set(["/d/e"]), true))).toEqual(["b", "c", "e"]);
  });

  test("no anchor, or one not shown (filtered out), starts the range at the clicked entry", () => {
    expect(names(rangeSelection(shown, null, "/d/c", new Set(["/d/a"]), false))).toEqual(["c"]);
    expect(names(rangeSelection(shown, "/d/hidden", "/d/c", new Set(), false))).toEqual(["c"]);
  });

  test("a click on an entry not shown changes nothing", () => {
    expect(names(rangeSelection(shown, "/d/a", "/d/zz", new Set(["/d/b"]), false))).toEqual(["b"]);
  });
});

describe("the store's anchor", () => {
  const entry = (name: string) => ({ name, path: `/d/${name}`, isDir: false }) as FileEntry;

  afterAll(async () => {
    const { useFileStore } = await import("../src/public/app/stores/fileStore");
    useFileStore.setState(useFileStore.getInitialState(), true);
  });

  test("a click sets the anchor, Shift+click extends from it over what is shown, keeping it", async () => {
    const { useFileStore } = await import("../src/public/app/stores/fileStore");
    useFileStore.setState({ entries: ["a", "b", ".c", "d", "e"].map(entry), showHidden: false, filterQuery: "", selectedPaths: new Set(), selectionAnchor: null });
    const s = useFileStore.getState;
    s().selectOnly("/d/b");
    s().selectRange("/d/e", false);
    // The dotfile is not shown, so it is not in the range.
    expect([...s().selectedPaths].sort()).toEqual(["/d/b", "/d/d", "/d/e"]);
    expect(s().selectionAnchor).toBe("/d/b");
    s().selectRange("/d/a", false);
    expect([...s().selectedPaths].sort()).toEqual(["/d/a", "/d/b"]);
  });

  test("Ctrl+click moves the anchor; clearing the selection drops it", async () => {
    const { useFileStore } = await import("../src/public/app/stores/fileStore");
    // Its own listing: the test must pass when run on its own, not only after the one above.
    useFileStore.setState({ entries: ["a", "b", ".c", "d", "e"].map(entry), showHidden: false, filterQuery: "", selectedPaths: new Set(), selectionAnchor: null });
    const s = useFileStore.getState;
    s().selectOnly("/d/a");
    s().toggleSelect("/d/d");
    expect(s().selectionAnchor).toBe("/d/d");
    s().selectRange("/d/e", true);
    expect([...s().selectedPaths].sort()).toEqual(["/d/a", "/d/d", "/d/e"]);
    s().clearSelection();
    expect(s().selectionAnchor).toBeNull();
    // With no anchor, a Shift+click starts one at the entry clicked.
    s().selectRange("/d/b", false);
    expect([...s().selectedPaths]).toEqual(["/d/b"]);
    expect(s().selectionAnchor).toBe("/d/b");
  });
});
