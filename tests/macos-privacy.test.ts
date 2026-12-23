import { test, expect, describe, beforeAll, afterAll, afterEach, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestClient, errMsg, loginAs } from "./helpers";
import { config } from "../src/config";
import {
  classifyDenial, denialMessage, fullDiskAccessHint, fullDiskAccessStatus, host, isPrivacyDenial, launchKindOf, parseFlags, places, probes,
  terminalFullDiskAccessHint,
} from "../src/lib/macos-privacy";

/** What a failed fs call looks like: an Error carrying the errno code. */
const errno = (code: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`${code}: simulated`), { code });

describe("isPrivacyDenial", () => {
  test("EPERM on macOS is a privacy denial", () => {
    expect(isPrivacyDenial(errno("EPERM"), "darwin")).toBe(true);
  });

  test("other failures on macOS are not: EACCES is plain permissions, ENOENT is missing", () => {
    for (const code of ["EACCES", "ENOENT", "ENOTDIR", "EIO"]) {
      expect(isPrivacyDenial(errno(code), "darwin")).toBe(false);
    }
    expect(isPrivacyDenial(new Error("no code"), "darwin")).toBe(false);
    expect(isPrivacyDenial(null, "darwin")).toBe(false);
    expect(isPrivacyDenial("EPERM", "darwin")).toBe(false);
  });

  test("EPERM elsewhere is not, so Linux behaviour is unchanged", () => {
    expect(isPrivacyDenial(errno("EPERM"), "linux")).toBe(false);
    expect(isPrivacyDenial(errno("EPERM"), "win32")).toBe(false);
  });
});

describe("hint text", () => {
  test("names the real program, the Settings pane and the restart", () => {
    const hint = fullDiskAccessHint("/usr/local/bin/anpan-os");
    expect(hint).toContain("System Settings → Privacy & Security → Full Disk Access");
    expect(hint).toContain("/usr/local/bin/anpan-os");
    expect(hint).toContain("launchctl kickstart -k system/io.anpan.anpan-os");
  });

  test("defaults to this process's own executable", () => {
    expect(fullDiskAccessHint()).toContain(process.execPath);
  });

  test("a likely privacy denial says which folder, the fix, what the grant opens up, and that it is not certain", () => {
    const msg = denialMessage("/Users/me/Documents", "privacy", "/opt/anpan", "service");
    expect(msg).toContain("macOS is blocking anpan-os from opening /Users/me/Documents");
    expect(msg).toContain(fullDiskAccessHint("/opt/anpan"));
    // The grant is broad: Messages, Mail and the like, not only the folder that failed.
    expect(msg).toMatch(/Messages|Mail/);
    expect(msg).toMatch(/already has Full Disk Access/);
  });

  test("a locked item is said to be locked, with how to unlock it, and no grant is suggested", () => {
    const msg = denialMessage("/Users/me/Documents/x", "locked", "/opt/anpan");
    expect(msg).toContain("/Users/me/Documents/x");
    expect(msg).toMatch(/locked/i);
    expect(msg).toMatch(/chflags|Get Info/);
    expect(msg).not.toContain("To fix it");
    expect(msg).not.toContain("/opt/anpan");
  });

  test("when something could not be made in a locked folder, the folder is the locked thing to unlock", () => {
    const msg = denialMessage("/Users/me/Documents/new", "locked", "/opt/anpan", "service", "/Users/me/Documents");
    expect(msg).toContain("/Users/me/Documents/new");
    expect(msg).toContain("its folder /Users/me/Documents is locked");
    expect(msg).toContain("chflags nouchg '/Users/me/Documents'");
    expect(msg).not.toContain("/Users/me/Documents/new is locked");
  });

  test("the unlock command is a shell-safe literal, whatever the folder is called", () => {
    const risky = "/Users/me/Documents/$HOME/`id`/$(whoami)/it's";
    const msg = denialMessage(risky, "locked", "/opt/anpan", "service", risky);
    // Single-quoted, the embedded single quote closed, escaped and reopened; nothing expands.
    expect(msg).toContain("chflags nouchg '/Users/me/Documents/$HOME/`id`/$(whoami)/it'\\''s'");
    expect(msg).not.toContain('chflags nouchg "');
  });

  test("a system-protected item is said to be, and no grant is suggested", () => {
    const msg = denialMessage("/usr/bin/x", "system", "/opt/anpan");
    expect(msg).toMatch(/System Integrity Protection|protected by macOS/);
    expect(msg).not.toContain("To fix it");
  });

  test("an unclear cause says so, offers the grant as one possibility, and explains its scope", () => {
    const msg = denialMessage("/Users/me/Somewhere/x", "unknown", "/opt/anpan", "service");
    expect(msg).toMatch(/not (clear|certain)|cannot tell|unclear/i);
    expect(msg).toContain("/opt/anpan");
    expect(msg).toMatch(/Messages|Mail/);
  });

  test("refused although Full Disk Access is granted: not a privacy problem, nothing to grant", () => {
    const msg = denialMessage("/Users/me/x", "granted-but-refused", "/opt/anpan");
    expect(msg).toMatch(/although anpan-os has Full Disk Access/);
    expect(msg).not.toContain("To fix it");
  });

  test("started by hand, the advice is for the terminal app and not the service", () => {
    const msg = denialMessage("/Users/me/Documents/x", "privacy", "/opt/anpan", "manual");
    expect(msg).toMatch(/terminal/i);
    expect(msg).not.toContain("launchctl");
    expect(msg).not.toContain("Add /opt/anpan");
    const service = denialMessage("/Users/me/Documents/x", "privacy", "/opt/anpan", "service");
    expect(service).toContain("launchctl kickstart");
    expect(service).toContain("/opt/anpan");
  });

  test("the terminal's own advice names the terminal app, not the service", () => {
    const text = terminalFullDiskAccessHint();
    expect(text).toMatch(/terminal/i);
    expect(text).toContain("Full Disk Access");
    expect(text).not.toContain("launchctl");
  });
});

describe("parseFlags", () => {
  test("reads the flags column of ls -ldO", () => {
    expect(parseFlags("drwx------@ 10 decky  staff  -         320 Sep  9 13:52 /Users/decky/Documents")).toEqual([]);
    expect(parseFlags("-rw-r--r--  1 decky  staff  uchg      12 Sep  9 13:52 /Users/decky/Documents/a")).toEqual(["uchg"]);
    expect(parseFlags("drwxr-xr-x  5 root   wheel  restricted,hidden 160 Sep  9 13:52 /usr")).toEqual(["restricted", "hidden"]);
  });
  test("an empty or odd answer is no flags", () => {
    expect(parseFlags("")).toEqual([]);
    expect(parseFlags("ls: nothing")).toEqual([]);
  });
});

describe("the same folder under its data-volume spelling", () => {
  test("/System/Volumes/Data/Users/... is the user's folder, not a system one", () => {
    const p = "/System/Volumes/Data/Users/me/Documents/x";
    expect(classifyDenial(p, [], "denied", "write")).toBe("privacy");
    expect(classifyDenial(p, [], "denied", "read")).toBe("privacy");
    // A real system folder under it is still the system's.
    expect(classifyDenial("/System/Volumes/Data/usr/bin/x", [], "unknown", "write")).toBe("system");
    expect(classifyDenial("/System/Library/x", [], "unknown", "write")).toBe("system");
  });
});

describe("launchKindOf", () => {
  test("a process started by launchd for the installed service is the service", () => {
    expect(launchKindOf({ XPC_SERVICE_NAME: "io.anpan.anpan-os" })).toBe("service");
  });
  test("one started from a terminal, or with anything else, is a manual launch", () => {
    for (const env of [{}, { XPC_SERVICE_NAME: "0" }, { XPC_SERVICE_NAME: "application.com.apple.Terminal.123" }]) {
      expect(launchKindOf(env)).toBe("manual");
    }
  });
});

describe("classifyDenial", () => {
  test("with the grant already there, a refusal anywhere is for another reason, not 'unclear'", () => {
    expect(classifyDenial("/Users/me/Projects/x", [], "granted", "read")).toBe("granted-but-refused");
    expect(classifyDenial("/opt/x", [], "granted", "write")).toBe("granted-but-refused");
    // Locked and system-protected writes are still those, grant or not.
    expect(classifyDenial("/opt/x", ["uchg"], "granted", "write")).toBe("locked");
  });

  const docs = "/Users/me/Documents/x";
  test("immutable flags mean locked, whatever the place or the grant", () => {
    for (const flag of ["uchg", "schg", "uimmutable", "simmutable"]) {
      expect(classifyDenial(docs, [flag], "denied", "write")).toBe("locked");
      expect(classifyDenial(docs, [flag], "granted", "write")).toBe("locked");
    }
  });
  test("restricted, or a system folder, means system-protected", () => {
    expect(classifyDenial("/usr/bin/x", ["restricted"], "unknown", "write")).toBe("system");
    for (const p of ["/System/Library/x", "/bin/ls", "/sbin/x", "/usr/lib/x"]) expect(classifyDenial(p, [], "unknown", "write")).toBe("system");
    // /usr/local is the user's, and not protected.
    expect(classifyDenial("/usr/local/x", [], "unknown", "write")).not.toBe("system");
  });
  test("a protected place with no lock and no grant is a likely privacy denial", () => {
    for (const p of [
      "/Users/me/Desktop/a", "/Users/me/Documents/a", "/Users/me/Downloads", "/Users/me/Library/Mobile Documents/x",
      "/Users/me/Library/Mail/x", "/Volumes/Backup/x",
    ]) {
      expect(classifyDenial(p, [], "denied", "read")).toBe("privacy");
      expect(classifyDenial(p, [], "unknown", "read")).toBe("privacy");
    }
  });
  test("a lock or SIP stops changes, not reading: a refused read or listing is never put down to them", () => {
    for (const flags of [["uchg"], ["schg"], ["restricted"]]) {
      expect(classifyDenial("/Users/me/Documents/x", flags, "denied", "read")).toBe("privacy");
      expect(classifyDenial("/Users/me/Documents/x", flags, "granted", "read")).toBe("granted-but-refused");
    }
    expect(classifyDenial("/System/Library/x", [], "unknown", "read")).toBe("unknown");
    expect(classifyDenial("/usr/lib/x", ["restricted"], "denied", "read")).toBe("unknown");
  });

  test("the same place with the grant already there is refused for another reason", () => {
    expect(classifyDenial(docs, [], "granted", "read")).toBe("granted-but-refused");
  });
  test("elsewhere, with nothing to go on, is unclear", () => {
    expect(classifyDenial("/Users/me/Projects/x", [], "denied", "read")).toBe("unknown");
    expect(classifyDenial("/opt/x", [], "unknown", "write")).toBe("unknown");
  });
});

describe("fullDiskAccessStatus", () => {
  test("is not-applicable off macOS, without probing", async () => {
    let probed = false;
    const probe = async () => { probed = true; };
    expect(await fullDiskAccessStatus("linux", probe)).toBe("not-applicable");
    expect(probed).toBe(false);
  });

  test("granted when the privacy database opens", async () => {
    expect(await fullDiskAccessStatus("darwin", async () => {})).toBe("granted");
  });

  test("denied on EPERM, which is what macOS's privacy protection answers", async () => {
    expect(await fullDiskAccessStatus("darwin", async () => { throw errno("EPERM"); })).toBe("denied");
  });

  test("unknown when the probe says nothing about the grant, ordinary 'access denied' included", async () => {
    // EACCES is the file's own mode bits (an unprivileged process at a root-only folder), which
    // is the same whether or not the grant exists.
    for (const code of ["EACCES", "ENOENT", "EIO"]) {
      expect(await fullDiskAccessStatus("darwin", async () => { throw errno(code); })).toBe("unknown");
    }
    expect(await fullDiskAccessStatus("darwin", async () => { throw new Error("odd"); })).toBe("unknown");
  });
});

// ─── The Files routes ─────────────────────────────────────────────────────────

let cookie: string;
let root: string;
const restores: (() => void)[] = [];

beforeAll(async () => {
  cookie = await loginAs();
  root = mkdtempSync(join(tmpdir(), "anpan-macos-privacy-"));
  mkdirSync(join(root, "Documents"), { recursive: true });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => { while (restores.length) restores.pop()?.(); });

/** Serve `root` as the files root, as `platform`, with `denied` refused by the filesystem as EPERM. */
function simulate(platform: NodeJS.Platform, denied: string, ops: (keyof typeof fsp)[] = ["readdir"]): void {
  const rootSpy = spyOn(config, "filesRoot", "get").mockReturnValue(root);
  const platSpy = spyOn(host, "platform", "get").mockReturnValue(platform);
  restores.push(() => rootSpy.mockRestore(), () => platSpy.mockRestore());
  for (const op of ops) {
    // Only the protected folder fails; everything else the app reads keeps working.
    const real = fsp[op] as (...a: unknown[]) => Promise<unknown>;
    const spy = spyOn(fsp, op as "readdir").mockImplementation(((...a: unknown[]) =>
      a[0] === denied ? Promise.reject(errno("EPERM")) : real(...a)) as never);
    restores.push(() => spy.mockRestore());
  }
}

/** Pretend the server was started as the installed service, or by hand from a terminal. */
function launchedAs(kind: "service" | "manual"): void {
  const spy = spyOn(host, "launchKind", "get").mockReturnValue(kind);
  restores.push(() => spy.mockRestore());
}

/** Name `path` as one of the places the privacy protection guards, as /Users/<me>/Documents is. */
function treatAsProtected(path: string): void {
  const rule = new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(/|$)`);
  places.privacy.push(rule);
  restores.push(() => { places.privacy.splice(places.privacy.indexOf(rule), 1); });
}

/** What the grant probe and the flags look-up find, in place of this machine's own. */
function stubProbes(tcc: () => Promise<void>, flags: string | ((path: string) => string)): void {
  const realTcc = probes.tcc, realFlags = probes.flags;
  probes.tcc = tcc;
  probes.flags = async path => (typeof flags === "string" ? flags : flags(path));
  restores.push(() => { probes.tcc = realTcc; probes.flags = realFlags; });
}

type FilesClient = {
  list:  { get:  (o: unknown) => Promise<{ error: { value: unknown } | null; status: number; data: unknown }> };
  mkdir: { post: (b: unknown, o: unknown) => Promise<{ error: { value: unknown } | null; status: number }> };
};
const files = () => createTestClient().api.files as unknown as FilesClient;

describe("GET /api/files/list", () => {
  test("with Full Disk Access granted, the 403 says it is refused for another reason", async () => {
    const docs = join(root, "Documents");
    simulate("darwin", docs);
    treatAsProtected(docs);
    stubProbes(async () => {}, "");
    const { error, status } = await files().list.get({ query: { path: docs }, headers: { cookie } });
    expect(status).toBe(403);
    const msg = errMsg(error?.value);
    expect(msg).toContain(docs);
    expect(msg).toMatch(/although anpan-os has Full Disk Access/);
    expect(msg).not.toContain("To fix it");
  });

  test("started by hand from a terminal, the 403 tells the terminal to be granted, not the service restarted", async () => {
    const docs = join(root, "Documents");
    simulate("darwin", docs);
    treatAsProtected(docs);
    launchedAs("manual");
    stubProbes(async () => { throw errno("EPERM"); }, "");
    const { error, status } = await files().list.get({ query: { path: docs }, headers: { cookie } });
    expect(status).toBe(403);
    const msg = errMsg(error?.value);
    expect(msg).toMatch(/terminal/i);
    expect(msg).not.toContain("launchctl");
  });

  test("a refusal where nothing says why is called unclear, with the grant offered as one possibility", async () => {
    const docs = join(root, "Documents");
    simulate("darwin", docs); // not named a protected place
    stubProbes(async () => { throw errno("EPERM"); }, "");
    const { error, status } = await files().list.get({ query: { path: docs }, headers: { cookie } });
    expect(status).toBe(403);
    const msg = errMsg(error?.value);
    expect(msg).toMatch(/not clear/);
    expect(msg).toContain("Full Disk Access");
    expect(msg).toMatch(/Messages|Mail/);
  });

  test("a locked folder that cannot be listed is still a privacy matter: a lock does not stop reading", async () => {
    const docs = join(root, "Documents");
    simulate("darwin", docs);
    treatAsProtected(docs);
    stubProbes(async () => { throw errno("EPERM"); }, "drwxr-xr-x  2 me  staff  uchg  64 Sep  9 13:52 " + docs);
    const { error, status } = await files().list.get({ query: { path: docs }, headers: { cookie } });
    expect(status).toBe(403);
    const msg = errMsg(error?.value);
    expect(msg).toContain("To fix it");
    expect(msg).not.toMatch(/the item is locked/);
  });

  test("a folder macOS refuses answers 403 with the Full Disk Access fix, not 'Not found'", async () => {
    const docs = join(root, "Documents");
    simulate("darwin", docs);
    treatAsProtected(docs);
    launchedAs("service");
    // The grant is missing, whatever this machine's own is; and no lock flag on the folder.
    stubProbes(async () => { throw errno("EPERM"); }, "");
    const { error, status } = await files().list.get({ query: { path: docs }, headers: { cookie } });
    expect(status).toBe(403);
    const msg = errMsg(error?.value);
    expect(msg).toContain(`macOS is blocking anpan-os from opening ${docs}`);
    expect(msg).toContain("Full Disk Access");
    expect(msg).toContain(process.execPath);
  });

  test("the same refusal off macOS stays 'Not found'", async () => {
    const docs = join(root, "Documents");
    simulate("linux", docs);
    const { error, status } = await files().list.get({ query: { path: docs }, headers: { cookie } });
    expect(status).toBe(404);
    expect(errMsg(error?.value)).toBe("Not found");
  });

  test("a folder that does not exist is still 'Not found' on macOS", async () => {
    simulate("darwin", join(root, "Documents"));
    const { error, status } = await files().list.get({ query: { path: join(root, "nope") }, headers: { cookie } });
    expect(status).toBe(404);
    expect(errMsg(error?.value)).toBe("Not found");
  });

  test("a readable folder still lists on macOS", async () => {
    mkdirSync(join(root, "Open"), { recursive: true });
    simulate("darwin", join(root, "Documents"));
    const { data, status } = await files().list.get({ query: { path: join(root, "Open") }, headers: { cookie } });
    expect(status).toBe(200);
    expect(data).toEqual([]);
  });
});

describe("POST /api/files/mkdir", () => {
  test("a refusal under a Files root that does not exist yet never looks above that root", async () => {
    const narrow = join(root, "narrow-not-made");
    const target = join(narrow, "a", "b");
    simulate("darwin", target, ["mkdir"]);
    // The root the Files page is limited to is the one that does not exist; everything above it
    // (the tests' folder) does, and is "locked": none of that may be looked at or named.
    const rootSpy = spyOn(config, "filesRoot", "get").mockReturnValue(narrow);
    restores.push(() => rootSpy.mockRestore());
    const asked: string[] = [];
    const realTcc = probes.tcc, realFlags = probes.flags;
    probes.tcc = async () => { throw errno("EPERM"); };
    probes.flags = async path => { asked.push(path); return `drwxr-xr-x  2 me  staff  uchg  64 Sep  9 13:52 ${path}`; };
    restores.push(() => { probes.tcc = realTcc; probes.flags = realFlags; });
    const { error, status } = await files().mkdir.post({ path: target }, { headers: { cookie } });
    expect(status).toBe(403);
    expect(asked.filter(p => !p.startsWith(narrow))).toEqual([]);
    const msg = errMsg(error?.value);
    expect(msg).not.toContain(`its folder ${root}`);
    expect(msg).not.toMatch(/is locked/);
  });

  test("a locked folder is said to be locked when a new folder is refused in it: the lock is on the parent that exists", async () => {
    const parent = join(root, "Documents");
    const target = join(parent, "new2");
    simulate("darwin", target, ["mkdir"]);
    // Only the existing folder carries the flag; asked about the folder not made yet, there is nothing.
    stubProbes(async () => { throw errno("EPERM"); }, path => path === parent ? `drwxr-xr-x  2 me  staff  uchg  64 Sep  9 13:52 ${parent}` : "");
    const { error, status } = await files().mkdir.post({ path: target }, { headers: { cookie } });
    expect(status).toBe(403);
    const msg = errMsg(error?.value);
    // The folder that exists and carries the flag is the one named as locked, not the one not made.
    expect(msg).toContain(`its folder ${parent} is locked`);
    expect(msg).toContain(`chflags nouchg '${parent}'`);
    expect(msg).not.toContain(`${target} is locked`);
    expect(msg).not.toContain("To fix it");
  });

  test("a refusal from macOS is 403 with the fix, not a bare 500", async () => {
    const target = join(root, "Documents", "new");
    simulate("darwin", target, ["mkdir"]);
    stubProbes(async () => { throw errno("EPERM"); }, "");
    const { error, status } = await files().mkdir.post({ path: target }, { headers: { cookie } });
    expect(status).toBe(403);
    expect(errMsg(error?.value)).toContain("Full Disk Access");
  });
});
