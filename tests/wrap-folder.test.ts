import { test, expect, describe } from "bun:test";
import { baseFolderName, commonNamePrefix, firstFreeName, folderNameProblem, suggestFolderName, truncateToBytes } from "../src/public/app/pages/files/wrap-folder";

const file = (name: string) => ({ name, isDir: false });
const dir = (name: string) => ({ name, isDir: true });

describe("suggestFolderName", () => {
  test("several entries: the words their names share", () => {
    expect(suggestFolderName([file("Holiday 2024 - 01.jpg"), file("Holiday 2024 - 02.jpg")], [])).toBe("Holiday 2024");
    expect(suggestFolderName([file("IMG_0001.JPG"), file("IMG_0002.JPG")], [])).toBe("IMG");
    expect(suggestFolderName([file("photo.jpg"), file("photo.png")], [])).toBe("photo");
    expect(suggestFolderName([file("Report2023.pdf"), file("Report2024.pdf")], [])).toBe("Report");
    expect(suggestFolderName([dir("Season 1"), dir("Season 2")], [])).toBe("Season");
  });

  test("a shared start that is not a whole word, or too short, gives the default", () => {
    expect(suggestFolderName([file("a.txt"), file("b.txt")], [])).toBe("New folder");
    expect(suggestFolderName([file("Summer.jpg"), file("Sunny.jpg")], [])).toBe("New folder");
    expect(suggestFolderName([file("ab-1.txt"), file("ab-2.txt")], [])).toBe("New folder");
  });

  test("one file: its name without the extension; one folder: the default", () => {
    expect(suggestFolderName([file("report.pdf")], [])).toBe("report");
    expect(suggestFolderName([file("archive.tar.gz")], [])).toBe("archive.tar");
    expect(suggestFolderName([dir("Photos")], [])).toBe("New folder");
  });

  test("a name taken in the folder gets the first free number", () => {
    expect(suggestFolderName([file("report.pdf")], ["report.pdf", "report"])).toBe("report (2)");
    expect(suggestFolderName([file("a"), file("b")], ["New folder", "New folder (2)"])).toBe("New folder (3)");
    // One file with no extension would be its own name: taken by the file itself.
    expect(suggestFolderName([file("README")], ["README"])).toBe("README (2)");
  });

  test("nothing selected gives the default", () => {
    expect(baseFolderName([])).toBe("New folder");
  });
});

describe("commonNamePrefix", () => {
  test("cut back to the start of the word or number it stops inside, then trimmed of separators", () => {
    expect(commonNamePrefix(["Holiday 2024 - 01", "Holiday 2024 - 02"])).toBe("Holiday 2024");
    expect(commonNamePrefix(["Live [Disc 1]", "Live [Disc 2]"])).toBe("Live [Disc");
    expect(commonNamePrefix(["band (live)", "band (studio)"])).toBe("band");
    expect(commonNamePrefix(["same", "same"])).toBe("same");
    expect(commonNamePrefix(["x"])).toBe("x");
    expect(commonNamePrefix([])).toBe("");
  });

  test("characters outside the BMP are not split", () => {
    expect(commonNamePrefix(["🎵 song 1", "🎵 song 2"])).toBe("🎵 song");
  });
});

describe("firstFreeName and folderNameProblem", () => {
  test("first free", () => {
    expect(firstFreeName("x", [])).toBe("x");
    expect(firstFreeName("x", ["x", "x (2)", "x (4)"])).toBe("x (3)");
  });

  test("any name already in the folder is refused, a wrapped entry's too; and the usual rules", () => {
    expect(folderNameProblem("a.txt", ["a.txt"])).toBe("An entry with this name already exists");
    expect(folderNameProblem("New", ["a.txt"])).toBeNull();
    expect(folderNameProblem("", [])).toBe("The name is empty");
    expect(folderNameProblem("a/b", [])).toContain("/");
    expect(folderNameProblem("..", [])).toContain("cannot be a name");
  });
});

describe("a numbered suggestion stays within the 255-byte name limit", () => {
  const bytes = (s: string) => new TextEncoder().encode(s).length;

  test("a long base is shortened to make room for the number", () => {
    const base = "x".repeat(252);
    const name = firstFreeName(base, [base]);
    expect(name).toBe(`${"x".repeat(251)} (2)`);
    expect(folderNameProblem(name, [base])).toBeNull();
  });

  test("a multibyte base is cut a whole character at a time", () => {
    const base = "日".repeat(85);   // 255 bytes
    const name = firstFreeName(base, [base]);
    expect(bytes(name)).toBeLessThanOrEqual(255);
    expect(name).toBe(`${"日".repeat(83)} (2)`);
    // An accent typed as its own character stays with its letter.
    expect(truncateToBytes("e\u0301".repeat(100), 10)).toBe("e\u0301".repeat(3));
  });

  test("after shortening, a name that is taken too moves on to the next number", () => {
    const base = "x".repeat(252);
    const taken = [base, `${"x".repeat(251)} (2)`];
    expect(firstFreeName(base, taken)).toBe(`${"x".repeat(251)} (3)`);
    // Past (9) the suffix grows, and the base shrinks with it.
    const many = [base, ...Array.from({ length: 8 }, (_, i) => `${"x".repeat(251)} (${i + 2})`)];
    expect(firstFreeName(base, many)).toBe(`${"x".repeat(250)} (10)`);
  });
});

