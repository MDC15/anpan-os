import { test, expect, describe } from "bun:test";
import {
  NO_RULES, applyRules, findPattern, initialSelection, padNumber, previewBatchRename, renameFolderNames, renameProblem, titleCase,
  type BatchRenameRules, type RenameSource,
} from "../src/public/app/pages/files/batch-rename";

/** A file (or, with a trailing "/", a folder) in /d. */
const src = (name: string): RenameSource => name.endsWith("/")
  ? { name: name.slice(0, -1), path: `/d/${name.slice(0, -1)}`, isDir: true }
  : { name, path: `/d/${name}`, isDir: false };

/** The rules with `patch` applied; numbering merged rather than replaced. */
function rules(patch: Partial<Omit<BatchRenameRules, "numbering">> & { numbering?: Partial<BatchRenameRules["numbering"]> } = {}): BatchRenameRules {
  return { ...NO_RULES, ...patch, numbering: { ...NO_RULES.numbering, ...patch.numbering } };
}

/** New names for `names` under `r`. */
function rename(names: string[], r: BatchRenameRules): string[] {
  const pattern = findPattern(r);
  if (typeof pattern === "string") throw new Error(pattern);
  return names.map((n, i) => applyRules(src(n), i, r, pattern));
}

describe("applyRules", () => {
  test("no rules: every name stays", () => {
    expect(rename(["a.txt", "b", "dir/", ".bashrc"], NO_RULES)).toEqual(["a.txt", "b", "dir", ".bashrc"]);
  });

  test("find and replace, plain text: case-insensitive by default, every match", () => {
    expect(rename(["IMG_001.jpg", "img_img.png"], rules({ find: "img", replace: "photo" })))
      .toEqual(["photo_001.jpg", "photo_photo.png"]);
  });

  test("case-sensitive, first match only", () => {
    expect(rename(["aAaA.txt"], rules({ find: "a", replace: "x", caseSensitive: true, replaceAll: false })))
      .toEqual(["xAaA.txt"]);
  });

  test("plain text is literal: regex characters and $ are not special", () => {
    expect(rename(["a.b(c).txt"], rules({ find: ".b(", replace: "$1" }))).toEqual(["a$1c).txt"]);
  });

  test("regex with groups", () => {
    expect(rename(["2024-12-27 trip.jpg"], rules({ find: "(\\d{4})-(\\d{2})-(\\d{2})", replace: "$3.$2.$1", regex: true })))
      .toEqual(["27.12.2024 trip.jpg"]);
  });

  test("the find applies to the name without its extension", () => {
    expect(rename(["jpg.jpg"], rules({ find: "jpg", replace: "x" }))).toEqual(["x.jpg"]);
  });

  test("prefix and suffix go around the name, before the extension", () => {
    expect(rename(["a.txt", "dir/"], rules({ prefix: "old-", suffix: "_v2" }))).toEqual(["old-a_v2.txt", "old-dir_v2"]);
  });

  test("numbering: start, step, padding, position and separator", () => {
    expect(rename(["a.jpg", "b.jpg", "c.jpg"], rules({ numbering: { enabled: true, start: 8, step: 2, pad: 3, position: "prefix", separator: " - " } })))
      .toEqual(["008 - a.jpg", "010 - b.jpg", "012 - c.jpg"]);
    expect(rename(["a.jpg", "b.jpg"], rules({ numbering: { enabled: true, start: 1, step: 1, pad: 0, position: "suffix", separator: "_" } })))
      .toEqual(["a_1.jpg", "b_2.jpg"]);
  });

  test("numbering follows the given order and can count down past zero", () => {
    expect(rename(["x", "y", "z"], rules({ numbering: { enabled: true, start: 1, step: -1, pad: 2, separator: "" } })))
      .toEqual(["01x", "00y", "-01z"]);
  });

  test("case rules change the name, not the extension", () => {
    expect(rename(["My File.TXT"], rules({ case: "lower" }))).toEqual(["my file.TXT"]);
    expect(rename(["My File.txt"], rules({ case: "upper" }))).toEqual(["MY FILE.txt"]);
    expect(rename(["the QUICK-brown fox's den.txt"], rules({ case: "title" }))).toEqual(["The Quick-Brown Fox's Den.txt"]);
  });

  test("case applies before the prefix, which stays as typed", () => {
    expect(rename(["ABC.txt"], rules({ case: "lower", prefix: "X-" }))).toEqual(["X-abc.txt"]);
  });

  test("extension: changed, removed, lower-cased; folders and dotfiles are left alone", () => {
    expect(rename(["a.JPEG", "b"], rules({ extension: { mode: "change", value: ".jpg" } }))).toEqual(["a.jpg", "b.jpg"]);
    expect(rename(["a.txt"], rules({ extension: { mode: "change", value: "" } }))).toEqual(["a"]);
    expect(rename(["A.JPG", "dir.X/"], rules({ extension: { mode: "lower", value: "" } }))).toEqual(["A.jpg", "dir.X"]);
    expect(rename([".bashrc"], rules({ extension: { mode: "change", value: "bak" } }))).toEqual([".bashrc.bak"]);
  });

  test("everything combined, in order: replace, case, prefix/suffix, number, extension", () => {
    expect(rename(["IMG_0001.JPG"], rules({
      find: "img_", replace: "", case: "title", prefix: "Trip ", suffix: "!",
      numbering: { enabled: true, start: 5, step: 1, pad: 2, position: "suffix", separator: "#" },
      extension: { mode: "lower", value: "" },
    }))).toEqual(["Trip 0001!#05.jpg"]);
  });
});

describe("previewBatchRename", () => {
  const folder = ["a.txt", "b.txt", "c.txt", "keep.txt", "taken.txt"];

  test("rows that change are renamed, the rest skipped as unchanged", () => {
    const p = previewBatchRename([src("a.txt"), src("keep.txt")], rules({ find: "a", replace: "z" }), folder);
    expect(p.rows.map(r => [r.newName, r.status])).toEqual([["z.txt", "rename"], ["keep.txt", "unchanged"]]);
    expect(p.renames).toBe(1);
    expect(p.canSave).toBe(true);
  });

  test("nothing to rename: Save stays off", () => {
    const p = previewBatchRename([src("a.txt"), src("b.txt")], NO_RULES, folder);
    expect(p.renames).toBe(0);
    expect(p.canSave).toBe(false);
  });

  test("two rows getting one name are both marked, and Save is off", () => {
    const p = previewBatchRename([src("a.txt"), src("b.txt")], rules({ find: "[ab]", replace: "x", regex: true }), folder);
    expect(p.rows.map(r => r.status)).toEqual(["invalid", "invalid"]);
    expect(p.rows[0]!.reason).toContain("same name");
    expect(p.canSave).toBe(false);
  });

  test("a name held by an entry not being renamed is taken; one being renamed away is free", () => {
    const taken = previewBatchRename([src("a.txt")], rules({ find: "a", replace: "taken" }), folder);
    expect(taken.rows[0]).toMatchObject({ status: "invalid", reason: "An entry with this name already exists" });
    // 1→2 while 2→3: 2 is freed by its own rename.
    const chain = previewBatchRename(
      [src("1.txt"), src("2.txt")],
      rules({ find: ".*", replace: "", regex: true, replaceAll: false, numbering: { enabled: true, start: 2, step: 1, pad: 0, separator: "" } }),
      ["1.txt", "2.txt"],
    );
    expect(chain.rows.map(r => [r.newName, r.status])).toEqual([["2.txt", "rename"], ["3.txt", "rename"]]);
    expect(chain.canSave).toBe(true);
    const shift = previewBatchRename(
      [src("b.txt"), src("a.txt")],
      rules({ find: ".*", replace: "", regex: true, replaceAll: false, numbering: { enabled: true, start: 0, step: 1, pad: 0, separator: "" } }),
      ["a.txt", "b.txt", "0.txt"],
    );
    // b→0 (taken by 0.txt, which stays), a→1.
    expect(shift.rows.map(r => r.status)).toEqual(["invalid", "rename"]);
  });

  test("an unchanged row keeps its name, so another row cannot take it", () => {
    const p = previewBatchRename([src("a.txt"), src("b.txt")], rules({ find: "b", replace: "a" }), folder);
    expect(p.rows.map(r => r.status)).toEqual(["unchanged", "invalid"]);
  });

  test("a real swap: a→b and b→a", () => {
    const p = previewBatchRename(
      [src("2.txt"), src("1.txt")],
      rules({ find: ".*", replace: "", regex: true, replaceAll: false, numbering: { enabled: true, start: 1, step: 1, pad: 0, separator: "" } }),
      ["1.txt", "2.txt"],
    );
    expect(p.rows.map(r => r.newName)).toEqual(["1.txt", "2.txt"]);
    expect(p.rows.map(r => r.status)).toEqual(["invalid", "invalid"]);
    expect(p.rows[0]!.reason).toContain("Swaps names");
    expect(p.canSave).toBe(false);
  });

  test("invalid characters and empty names are marked with their reason", () => {
    const slash = previewBatchRename([src("a.txt")], rules({ prefix: "x/" }), folder);
    expect(slash.rows[0]).toMatchObject({ status: "invalid", reason: "A name cannot contain /" });
    const empty = previewBatchRename([src("dir/")], rules({ find: "dir", replace: "" }), ["dir"]);
    expect(empty.rows[0]).toMatchObject({ status: "invalid", reason: "The name is empty" });
    const dots = previewBatchRename([src("x/")], rules({ find: "x", replace: ".." }), ["x"]);
    expect(dots.rows[0]!.status).toBe("invalid");
  });

  test("a bad regular expression is reported once, and nothing can be saved", () => {
    const p = previewBatchRename([src("a.txt")], rules({ find: "(", regex: true }), folder);
    expect(p.error).toContain("Invalid pattern");
    expect(p.rows[0]!.status).toBe("unchanged");
    expect(p.canSave).toBe(false);
  });
});

describe("single rename checks", () => {
  const folder = ["a.txt", "B.txt", "dir"];

  test("an unchanged name is fine, a taken one is not, case counts", () => {
    expect(renameProblem({ name: "a.txt" }, "a.txt", folder)).toBeNull();
    expect(renameProblem({ name: "a.txt" }, "dir", folder)).toBe("An entry with this name already exists");
    expect(renameProblem({ name: "a.txt" }, "b.txt", folder)).toBeNull();
    expect(renameProblem({ name: "a.txt" }, "A.txt", folder)).toBeNull();
  });

  test("invalid names are refused with their reason", () => {
    expect(renameProblem({ name: "a.txt" }, "", folder)).toBe("The name is empty");
    expect(renameProblem({ name: "a.txt" }, "x/y", folder)).toContain("/");
    expect(renameProblem({ name: "a.txt" }, "..", folder)).toContain("cannot be a name");
  });

  test("the field opens with the name before the extension selected", () => {
    expect(initialSelection("photo.jpg", false)).toEqual([0, 5]);
    expect(initialSelection("archive.tar.gz", false)).toEqual([0, 11]);
    expect(initialSelection("my.folder", true)).toEqual([0, 9]);
    expect(initialSelection(".bashrc", false)).toEqual([0, 7]);
  });
});

describe("helpers", () => {
  test("padNumber", () => {
    expect(padNumber(7, 3)).toBe("007");
    expect(padNumber(1234, 2)).toBe("1234");
    expect(padNumber(-3, 2)).toBe("-03");
    expect(padNumber(5, 0)).toBe("5");
  });

  test("titleCase", () => {
    expect(titleCase("hello WORLD")).toBe("Hello World");
    // A combining accent belongs to its word: "e" + U+0301 starts "élan", not two words.
    expect(titleCase("e\u0301lan vital")).toBe("E\u0301lan Vital");
    expect(titleCase("élan vital_2go")).toBe("Élan Vital_2go");
  });
});

describe("the names a rename is checked against", () => {
  const entries = [{ name: "a" }, { name: ".hidden" }];

  test("every name of the folder on screen when it is the targets' folder", () => {
    expect(renameFolderNames([{ path: "/d/a" }], "/d", entries)).toEqual(["a", ".hidden"]);
    expect(renameFolderNames([{ path: "/top" }], "/", entries)).toEqual(["a", ".hidden"]);
  });

  test("none once the page shows another folder, or with nothing to rename", () => {
    expect(renameFolderNames([{ path: "/d/a" }], "/elsewhere", entries)).toBeNull();
    expect(renameFolderNames([], "/d", entries)).toBeNull();
  });
});


describe("preview column widths", () => {
  test("a column starts wide enough for its longest name, within 140 and 560 pixels", async () => {
    const { initialColumnWidth } = await import("../src/public/app/pages/files/batch-rename");
    expect(initialColumnWidth([])).toBe(140);
    expect(initialColumnWidth(["a.txt"])).toBe(140);
    expect(initialColumnWidth(["x".repeat(40)])).toBe(Math.round(40 * 8.5 + 24));
    expect(initialColumnWidth(["short", "x".repeat(200)])).toBe(560);
    // Counted in characters, not UTF-16 units: an emoji is one.
    expect(initialColumnWidth(["😀".repeat(40)])).toBe(initialColumnWidth(["x".repeat(40)]));
  });

  test("a dragged width is kept between the narrowest and widest allowed, in whole pixels", async () => {
    const { clampColumnWidth, PREVIEW_COLUMN_MIN, PREVIEW_COLUMN_MAX } = await import("../src/public/app/pages/files/batch-rename");
    expect(clampColumnWidth(10)).toBe(PREVIEW_COLUMN_MIN);
    expect(clampColumnWidth(99999)).toBe(PREVIEW_COLUMN_MAX);
    expect(clampColumnWidth(300.6)).toBe(301);
  });
});
