import { test, expect, describe } from "bun:test";
import { entryMenu, iconRow, pasteDestination, type MenuInput, type MenuNode } from "../src/public/app/pages/files/context-menu-model";

/** The menu as text: items by id, submenus as "group[a,b]", separators as "|". */
function shape(nodes: MenuNode[]): string[] {
  return nodes.map(n => n.kind === "separator" ? "|" : n.kind === "group" ? `${n.id}[${n.items.map(i => i.id).join(",")}]` : n.id);
}

function input(patch: Partial<MenuInput> & { name?: string; isDir?: boolean } = {}): MenuInput {
  const name = patch.name ?? "notes.txt";
  const isDir = patch.isDir ?? false;
  const ext = isDir ? "" : (name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "");
  const entry = patch.entry ?? { name, path: `/d/${name}`, isDir, ext };
  return {
    entry,
    targets: patch.targets ?? [{ path: entry.path }],
    currentPath: patch.currentPath ?? "/d",
    clipboard: patch.clipboard ?? null,
    music: patch.music ?? null,
    sharing: patch.sharing ?? false,
    shared: patch.shared ?? false,
  };
}

describe("the entry menu's list", () => {
  test("a plain file: Open and Download, Organize and Copy Path, Compress alone, then Permissions and Info", () => {
    expect(shape(entryMenu(input()))).toEqual([
      "open", "download", "|",
      "organize[copy-to,move-to,wrap]", "copy-path[copy-path-full,copy-path-name,copy-path-stem]", "compress", "|",
      "permissions", "info",
    ]);
  });

  test("an archive gets an Archive submenu with what applies", () => {
    expect(shape(entryMenu(input({ name: "a.zip" })))).toContain("archive[compress,extract-here,extract-to]");
  });

  test("audio files get a Music submenu, counted over the checked tracks", () => {
    const menu = entryMenu(input({ name: "song.mp3", music: { kind: "audio", tracks: 3 } }));
    expect(shape(menu)).toContain("music[music-open,music-next,music-queue,music-playlist]");
    const music = menu.find(n => n.kind === "group" && n.id === "music");
    expect(music?.kind === "group" && music.items.map(i => i.label)).toEqual(["Open in Music Player", "Play Next 3 tracks", "Add 3 tracks to Queue", "Add 3 tracks to Playlist…"]);
    // An MP3 also has its tags, alone: no one-item submenu.
    expect(shape(menu)).toContain("edit-id3");
  });

  test("a submenu with a single item shows that item instead", () => {
    const flac = shape(entryMenu(input({ name: "track.flac", music: { kind: "audio", tracks: 1 } })));
    expect(flac).toContain("convert-mp3");
    expect(flac.some(s => s.startsWith("convert["))).toBe(false);
    const m3u = shape(entryMenu(input({ name: "list.m3u", music: { kind: "m3u" } })));
    expect(m3u).toContain("music-m3u");
  });

  test("a folder: no Download; Play folder and Convert FLACs alone; Share… when sharing is set up", () => {
    const menu = shape(entryMenu(input({ name: "Albums", isDir: true, music: { kind: "folder" }, sharing: true })));
    expect(menu).not.toContain("download");
    expect(menu).toContain("music-folder");
    expect(menu).toContain("convert-folder");
    expect(menu.slice(-3)).toEqual(["share", "permissions", "info"]);
    const shared = shape(entryMenu(input({ name: "Albums", isDir: true, sharing: true, shared: true })));
    expect(shared).toContain("remove-share");
    expect(shape(entryMenu(input({ name: "Albums", isDir: true })))).not.toContain("share");
  });

  test("several checked: the counted items say how many", () => {
    const menu = entryMenu(input({ targets: [{ path: "/d/a" }, { path: "/d/b" }, { path: "/d/c" }] }));
    const organize = menu.find(n => n.kind === "group" && n.id === "organize");
    expect(organize?.kind === "group" && organize.items.map(i => i.label)).toEqual(["Copy 3 items to…", "Move 3 items to…", "Wrap 3 items in new folder…"]);
    expect(menu.find(n => n.kind === "item" && n.id === "compress")).toMatchObject({ label: "Compress 3 items to zip" });
  });
});

describe("the icon row", () => {
  test("Cut, Copy, Rename, Delete, counted; no Paste icon unless the menu is on one folder", () => {
    const row = iconRow(input({ targets: [{ path: "/d/a" }, { path: "/d/b" }], clipboard: { op: "copy", paths: ["/e/x"] } }));
    expect(row.map(b => [b.id, b.label, b.disabled])).toEqual([
      ["cut", "Cut 2 items", false], ["copy", "Copy 2 items", false],
      ["rename", "Rename 2 items…", false], ["delete", "Delete 2 items…", false],
    ]);
    expect(iconRow(input())[2]!.label).toBe("Rename…");
  });

  test("on one folder, Paste is an icon that goes into it, named after it; off with nothing to paste", () => {
    const folder = input({ name: "Inbox", isDir: true, clipboard: { op: "copy", paths: ["/e/x"] } });
    expect(pasteDestination(folder)).toBe("/d/Inbox");
    expect(iconRow(folder)[2]).toMatchObject({ id: "paste", label: "Paste 1 item into “Inbox”", disabled: false });
    const empty = input({ name: "Inbox", isDir: true });
    expect(iconRow(empty)[2]).toMatchObject({ id: "paste", label: "Paste into “Inbox”", disabled: true, reason: "Nothing to paste" });
    // And no "Paste Here" in the list: one way to paste, so where it lands is never a guess.
    expect(entryMenu(folder).some(n => n.kind === "item" && n.id === "paste-here")).toBe(false);
  });

  test("on a file, or several entries, Paste is \"Paste Here\" in the list, into the folder on screen", () => {
    const clipboard = { op: "copy" as const, paths: ["/e/x", "/e/y"] };
    for (const opened of [
      input({ clipboard }),
      input({ name: "Inbox", isDir: true, targets: [{ path: "/d/Inbox" }, { path: "/d/Other" }], clipboard }),
    ]) {
      expect(pasteDestination(opened)).toBe("/d");
      expect(iconRow(opened).some(b => b.id === "paste")).toBe(false);
      expect(entryMenu(opened).find(n => n.kind === "item" && n.id === "paste-here")).toMatchObject({ label: "Paste 2 items Here" });
    }
    // Nothing on the clipboard, or nowhere it can go: no Paste Here at all.
    expect(entryMenu(input()).some(n => n.kind === "item" && n.id === "paste-here")).toBe(false);
    const back = input({ clipboard: { op: "cut", paths: ["/d/other.txt"] } });
    expect(entryMenu(back).some(n => n.kind === "item" && n.id === "paste-here")).toBe(false);
  });

  test("Paste into a folder is off where it cannot go: into a folder being moved", () => {
    const intoItself = input({ name: "Inbox", isDir: true, clipboard: { op: "cut", paths: ["/d/Inbox"] } });
    expect(iconRow(intoItself)[2]).toMatchObject({ id: "paste", disabled: true, reason: "A folder cannot be moved into itself" });
  });
});
