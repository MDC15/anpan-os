import { test, expect, describe, beforeAll, beforeEach, afterAll, spyOn } from "bun:test";
import { existsSync, linkSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { renameFs } from "../src/lib/rename-batch";
import { TEST_JWT, loginAs } from "./helpers";

/**
 * The rename routes. A single rename never replaces what is at its destination; a batch is
 * checked whole before anything is renamed, and when one rename fails part-way, those done
 * are put back. Each test works in a fresh folder of its own.
 */

const app = createApp(TEST_JWT);

/** Whether the temporary folder keeps "aB" and "Ab" apart: the hard-link test needs both names. */
const caseSensitiveTmp = (() => {
  const probe = mkdtempSync(join(tmpdir(), "anpan-case-"));
  try {
    writeFileSync(join(probe, "aB"), "");
    return !existsSync(join(probe, "Ab"));
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();
let cookie: string;
let root: string;
let dir: string;
let n = 0;

function post(route: string, body: unknown) {
  return app.handle(new Request(`http://localhost/api/files/${route}`, {
    method:  "POST",
    body:    JSON.stringify(body),
    headers: { cookie, "content-type": "application/json" },
  }));
}

/** POST a batch of renames given as names in `dir`. */
function batch(pairs: [string, string][]) {
  return post("rename-batch", { renames: pairs.map(([from, to]) => ({ from: join(dir, from), to: join(dir, to) })) });
}

/** What is in `dir`, sorted, with each file's contents: so a test sees which file went where. */
async function state(): Promise<string[]> {
  const names = readdirSync(dir).sort();
  return Promise.all(names.map(async name => {
    const file = Bun.file(join(dir, name));
    return (await file.exists()) ? `${name}=${await file.text()}` : `${name}/`;
  }));
}

/** Fill `dir` with files whose contents are their names, and the folders given with a "/". */
async function fill(...names: string[]) {
  for (const name of names) {
    if (name.endsWith("/")) mkdirSync(join(dir, name.slice(0, -1)));
    else await Bun.write(join(dir, name), name);
  }
}

beforeAll(async () => {
  cookie = await loginAs();
  root = mkdtempSync(join(tmpdir(), "anpan-rename-"));
});
beforeEach(() => {
  dir = join(root, `t${n++}`);
  mkdirSync(dir);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("POST /rename", () => {
  test("renames to a free name", async () => {
    await fill("a.txt");
    const res = await post("rename", { from: join(dir, "a.txt"), to: join(dir, "b.txt") });
    expect(res.status).toBe(200);
    expect(await state()).toEqual(["b.txt=a.txt"]);
  });

  test("refuses a name already taken, by a file or an empty folder, and changes nothing", async () => {
    await fill("a.txt", "b.txt", "empty/");
    const onFile = await post("rename", { from: join(dir, "a.txt"), to: join(dir, "b.txt") });
    expect(onFile.status).toBe(409);
    expect(((await onFile.json()) as { error: string }).error).toContain("already exists");
    expect((await post("rename", { from: join(dir, "a.txt"), to: join(dir, "empty") })).status).toBe(409);
    expect(await state()).toEqual(["a.txt=a.txt", "b.txt=b.txt", "empty/"]);
  });

  test("a missing source is a 404", async () => {
    expect((await post("rename", { from: join(dir, "gone"), to: join(dir, "x") })).status).toBe(404);
  });

  test("a path with a NUL in it is refused, not cut short at the NUL", async () => {
    await fill("a.txt");
    const res = await post("rename", { from: `${join(dir, "a.txt")}\0junk`, to: join(dir, "b.txt") });
    expect(res.status).toBe(400);
    expect((await post("rename", { from: join(dir, "a.txt"), to: `${join(dir, "b.txt")}\0junk` })).status).toBe(400);
    expect(await state()).toEqual(["a.txt=a.txt"]);
  });
});

describe("POST /rename-batch", () => {
  test("renames every entry and answers each result in the order given", async () => {
    await fill("a.txt", "b.txt", "folder/");
    const res = await batch([["a.txt", "1.txt"], ["b.txt", "2.txt"], ["folder", "renamed"]]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; results: { from: string; status: string }[] };
    expect(body.ok).toBe(true);
    expect(body.results.map(r => [r.from.slice(dir.length + 1), r.status])).toEqual([
      ["a.txt", "renamed"], ["b.txt", "renamed"], ["folder", "renamed"],
    ]);
    expect(await state()).toEqual(["1.txt=a.txt", "2.txt=b.txt", "renamed/"]);
  });

  test("a chain runs in the order that frees each name first (a→b, b→c)", async () => {
    await fill("a", "b");
    expect((await batch([["a", "b"], ["b", "c"]])).status).toBe(200);
    expect(await state()).toEqual(["b=a", "c=b"]);
  });

  test("a swap is refused with a clear message, and nothing is renamed", async () => {
    await fill("a", "b", "c");
    const res = await batch([["a", "b"], ["b", "c"], ["c", "a"]]);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("would swap names");
    expect(await state()).toEqual(["a=a", "b=b", "c=c"]);
  });

  test("a name taken by an entry not being renamed is refused before anything is renamed", async () => {
    await fill("a", "b", "taken");
    const res = await batch([["a", "x"], ["b", "taken"]]);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe('"taken" already exists');
    expect(await state()).toEqual(["a=a", "b=b", "taken=taken"]);
  });

  test("two entries given one new name are refused", async () => {
    await fill("a", "b");
    const res = await batch([["a", "same"], ["b", "same"]]);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('Two entries would be named "same"');
  });

  test("invalid names are refused: empty, . and .., a NUL, one too long", async () => {
    await fill("a");
    for (const bad of [`${dir}/`, `${dir}/.`, `${dir}/..`, `${dir}/x\0y`, `${dir}/${"x".repeat(256)}`]) {
      const res = await post("rename-batch", { renames: [{ from: join(dir, "a"), to: bad }] });
      expect(res.status).toBe(400);
    }
    expect(await state()).toEqual(["a=a"]);
  });

  test("a source path with a NUL in it is refused", async () => {
    await fill("a");
    const res = await post("rename-batch", { renames: [{ from: `${join(dir, "a")}\0x`, to: join(dir, "b") }] });
    expect(res.status).toBe(400);
    expect(await state()).toEqual(["a=a"]);
  });

  test("every entry must stay in one folder", async () => {
    await fill("a", "sub/");
    expect((await batch([["a", "sub/a"]])).status).toBe(400);
    const elsewhere = await post("rename-batch", { renames: [{ from: join(dir, "a"), to: join(root, "a") }] });
    expect(elsewhere.status).toBe(400);
    expect(await state()).toEqual(["a=a", "sub/"]);
  });

  test("an unchanged name, a source listed twice, and an empty batch are refused", async () => {
    await fill("a");
    expect((await batch([["a", "a"]])).status).toBe(400);
    expect((await batch([["a", "x"], ["a", "y"]])).status).toBe(400);
    expect((await post("rename-batch", { renames: [] })).status).toBe(400);
  });

  test("a missing source is a 404, and the rest are not renamed", async () => {
    await fill("a");
    expect((await batch([["a", "x"], ["gone", "y"]])).status).toBe(404);
    expect(await state()).toEqual(["a=a"]);
  });

  test("an entry outside the files root is refused", async () => {
    await fill("a");
    const spy = spyOn(config, "filesRoot", "get").mockReturnValue(join(dir, "sub"));
    try {
      expect((await batch([["a", "x"]])).status).toBe(403);
    } finally {
      spy.mockRestore();
    }
    expect(await state()).toEqual(["a=a"]);
  });

  test("a rename failing part-way puts back the ones done, and says which failed", async () => {
    await fill("a", "b", "c");
    const real = renameFs.renameNoReplace.bind(renameFs);
    let calls = 0;
    const spy = spyOn(renameFs, "renameNoReplace").mockImplementation(async (from, to) => {
      if (++calls === 3) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return real(from, to);
    });
    try {
      const res = await batch([["a", "1"], ["b", "2"], ["c", "3"]]);
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: string; rolledBack: boolean; results: { status: string }[] };
      expect(body.rolledBack).toBe(true);
      expect(body.error).toBe('"c" could not be renamed: it is in use. Nothing was renamed.');
      expect(body.results.map(r => r.status)).toEqual(["undone", "undone", "failed"]);
    } finally {
      spy.mockRestore();
    }
    expect(await state()).toEqual(["a=a", "b=b", "c=c"]);
  });

  test("a name taken between the check and the rename stops the batch, and it is undone", async () => {
    await fill("a", "b");
    const real = renameFs.renameNoReplace.bind(renameFs);
    let calls = 0;
    const spy = spyOn(renameFs, "renameNoReplace").mockImplementation(async (from, to) => {
      // Someone else creates "2" just before the second rename.
      if (++calls === 2) await Bun.write(join(dir, "2"), "intruder");
      return real(from, to);
    });
    try {
      const res = await batch([["a", "1"], ["b", "2"]]);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toStartWith('"2" already exists.');
    } finally {
      spy.mockRestore();
    }
    expect(await state()).toEqual(["2=intruder", "a=a", "b=b"]);
  });

  test("a rename back that fails too is reported, with a 500 and the entry still renamed", async () => {
    await fill("a", "b");
    const real = renameFs.renameNoReplace.bind(renameFs);
    let calls = 0;
    const spy = spyOn(renameFs, "renameNoReplace").mockImplementation(async (from, to) => {
      calls++;
      if (calls === 2 || calls === 3) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return real(from, to);
    });
    try {
      const res = await batch([["a", "1"], ["b", "2"]]);
      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: string; rolledBack: boolean; results: { status: string; error?: string }[] };
      expect(body.rolledBack).toBe(false);
      expect(body.error).toContain("could not be undone");
      expect(body.results[0]).toMatchObject({ status: "renamed", error: "could not be renamed back: permission denied" });
      expect(body.results[1]).toMatchObject({ status: "failed" });
    } finally {
      spy.mockRestore();
    }
    expect(await state()).toEqual(["1=a", "b=b"]);
  });

  // Two names differing only in case cannot coexist on a filesystem that ignores case.
  test.skipIf(!caseSensitiveTmp)("two hard links whose names differ only in case are two entries: the rename is refused", async () => {
    // On a filesystem that keeps case these are separate names for one file. rename() from
    // one to the other does nothing and reports success, so it must not pass for a case-only rename.
    await fill("photo.JPG");
    linkSync(join(dir, "photo.JPG"), join(dir, "photo.jpg"));
    const res = await batch([["photo.JPG", "photo.jpg"]]);
    expect(res.status).toBe(409);
    expect((await post("rename", { from: join(dir, "photo.JPG"), to: join(dir, "photo.jpg") })).status).toBe(409);
    expect(readdirSync(dir).sort()).toEqual(["photo.JPG", "photo.jpg"]);
  });

  test("on a filesystem that ignores case, A→b with B→C is a chain: B is renamed first", async () => {
    await fill("A", "B");
    // Stand in for a case-insensitive filesystem over the real folder: a name finds the entry
    // spelled any way, and a rename onto a name another entry has in any case is refused.
    const entryNamed = (path: string) => {
      const found = readdirSync(dirname(path)).find(n => n.toLowerCase() === basename(path).toLowerCase());
      if (!found) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return join(dirname(path), found);
    };
    const lstat = spyOn(renameFs, "lstat").mockImplementation(async (path) => lstatSync(entryNamed(path)));
    const move = spyOn(renameFs, "renameNoReplace").mockImplementation(async (from, to) => {
      const clash = readdirSync(dir).some(n => n.toLowerCase() === basename(to).toLowerCase() && n !== basename(from));
      if (clash) return "exists";
      renameSync(from, to);
      return "renamed";
    });
    try {
      expect((await batch([["A", "b"], ["B", "C"]])).status).toBe(200);
    } finally {
      lstat.mockRestore();
      move.mockRestore();
    }
    expect(await state()).toEqual(["C=B", "b=A"]);
  });

  test("on such a filesystem a case-only rename of an entry is allowed, a swap by case is not", async () => {
    await fill("a", "b");
    const entryNamed = (path: string) => {
      const found = readdirSync(dirname(path)).find(n => n.toLowerCase() === basename(path).toLowerCase());
      if (!found) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return join(dirname(path), found);
    };
    const lstat = spyOn(renameFs, "lstat").mockImplementation(async (path) => lstatSync(entryNamed(path)));
    try {
      expect((await batch([["a", "B"], ["b", "A"]])).status).toBe(409);
      expect((await batch([["a", "A"]])).status).toBe(200);
    } finally {
      lstat.mockRestore();
    }
    expect(await state()).toEqual(["A=a", "b=b"]);
  });

  test("in a folder that ignores case, two new names differing only in case are refused before any rename", async () => {
    await fill("a", "b");
    const entryNamed = (path: string) => {
      const found = readdirSync(dirname(path)).find(n => n.toLowerCase() === basename(path).toLowerCase());
      if (!found) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return join(dirname(path), found);
    };
    const lstat = spyOn(renameFs, "lstat").mockImplementation(async (path) => lstatSync(entryNamed(path)));
    const move = spyOn(renameFs, "renameNoReplace");
    try {
      const res = await batch([["a", "Photo"], ["b", "photo"]]);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('Two entries would be named "photo"');
      expect(move).not.toHaveBeenCalled();
    } finally {
      lstat.mockRestore();
      move.mockRestore();
    }
    expect(await state()).toEqual(["a=a", "b=b"]);
  });

  test("in a folder that keeps case, those two names are two entries", async () => {
    await fill("a", "b");
    expect((await batch([["a", "Photo"], ["b", "photo"]])).status).toBe(caseSensitiveTmp ? 200 : 400);
  });

  test("the case probe passes over a name whose swapped case toLowerCase does not undo (ß)", async () => {
    // "ß" swaps to "SS", whose lower case is "ss": it cannot tell whether the folder ignores
    // case, and taking it as the probe would read this folder as one that keeps case.
    await fill("ß", "a", "b");
    const entryNamed = (path: string) => {
      const found = readdirSync(dirname(path)).find(n => n.toLowerCase() === basename(path).toLowerCase());
      if (!found) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return join(dirname(path), found);
    };
    const readdir = spyOn(renameFs, "readdir").mockImplementation(async () => ["ß", "a", "b"]);
    const lstat = spyOn(renameFs, "lstat").mockImplementation(async (path) => lstatSync(entryNamed(path)));
    const move = spyOn(renameFs, "renameNoReplace");
    try {
      const res = await batch([["a", "Photo"], ["b", "photo"]]);
      expect(res.status).toBe(400);
      expect(move).not.toHaveBeenCalled();
    } finally {
      readdir.mockRestore();
      lstat.mockRestore();
      move.mockRestore();
    }
  });

  test("in a folder that ignores case, two spellings of one entry are one source, listed twice", async () => {
    await fill("a", "b");
    const entryNamed = (path: string) => {
      const found = readdirSync(dirname(path)).find(n => n.toLowerCase() === basename(path).toLowerCase());
      if (!found) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return join(dirname(path), found);
    };
    const lstat = spyOn(renameFs, "lstat").mockImplementation(async (path) => lstatSync(entryNamed(path)));
    const move = spyOn(renameFs, "renameNoReplace");
    try {
      const res = await batch([["a", "x"], ["A", "y"]]);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('"A" is listed twice');
      expect(move).not.toHaveBeenCalled();
    } finally {
      lstat.mockRestore();
      move.mockRestore();
    }
    expect(await state()).toEqual(["a=a", "b=b"]);
  });
});

