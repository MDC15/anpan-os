import { test, expect, describe } from "bun:test";
import { entryNameProblem, renameOrder, splitName } from "../src/lib/entry-names";

describe("entryNameProblem", () => {
  test("ordinary names, spaces and unicode included, are fine", () => {
    for (const name of ["a.txt", " leading", "trailing ", "日本語.md", "...", "..x", ".bashrc", "a\\b"]) {
      expect(entryNameProblem(name)).toBeNull();
    }
  });

  test("empty, . and .., a slash, a NUL and an over-long name are refused, each with its reason", () => {
    expect(entryNameProblem("")).toBe("The name is empty");
    expect(entryNameProblem(".")).toContain("cannot be a name");
    expect(entryNameProblem("..")).toContain("cannot be a name");
    expect(entryNameProblem("a/b")).toContain("/");
    expect(entryNameProblem("a\0b")).toContain("NUL");
    expect(entryNameProblem("x".repeat(255))).toBeNull();
    expect(entryNameProblem("x".repeat(256))).toContain("255 bytes");
    // Counted in bytes: 86 three-byte characters are 258 bytes.
    expect(entryNameProblem("日".repeat(86))).toContain("255 bytes");
  });
});

describe("splitName", () => {
  test("splits at the last dot", () => {
    expect(splitName("photo.jpg")).toEqual({ stem: "photo", ext: "jpg" });
    expect(splitName("archive.tar.gz")).toEqual({ stem: "archive.tar", ext: "gz" });
  });

  test("folders, dotfiles, names without a dot or ending in one have no extension", () => {
    expect(splitName("my.folder", true)).toEqual({ stem: "my.folder", ext: "" });
    expect(splitName(".bashrc")).toEqual({ stem: ".bashrc", ext: "" });
    expect(splitName("README")).toEqual({ stem: "README", ext: "" });
    expect(splitName("odd.")).toEqual({ stem: "odd.", ext: "" });
  });

  test("a dotfile with an extension keeps its leading dot in the stem", () => {
    expect(splitName(".config.json")).toEqual({ stem: ".config", ext: "json" });
  });
});

describe("renameOrder", () => {
  const p = (from: string, to: string) => ({ from, to });

  test("independent renames keep their order", () => {
    expect(renameOrder([p("a", "x"), p("b", "y")])).toEqual({ order: [0, 1] });
  });

  test("a chain runs from its end, so each name is freed before it is taken", () => {
    // a→b must wait for b→c, which must wait for c→d.
    expect(renameOrder([p("a", "b"), p("b", "c"), p("c", "d")])).toEqual({ order: [2, 1, 0] });
    expect(renameOrder([p("c", "d"), p("a", "b"), p("b", "c")])).toEqual({ order: [0, 2, 1] });
  });

  test("a swap or a longer ring has no order, and is named", () => {
    expect(renameOrder([p("a", "b"), p("b", "a")])).toEqual({ cycle: ["a", "b"] });
    expect(renameOrder([p("x", "y"), p("a", "b"), p("b", "c"), p("c", "a")])).toEqual({ cycle: ["a", "b", "c"] });
  });

  test("a chain leading into a ring reports the ring alone", () => {
    expect(renameOrder([p("z", "a"), p("a", "b"), p("b", "a")])).toEqual({ cycle: ["a", "b"] });
  });
});
