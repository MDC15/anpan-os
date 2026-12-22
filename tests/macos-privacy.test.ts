import { test, expect, describe, beforeAll, afterAll, afterEach, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestClient, errMsg, loginAs } from "./helpers";
import { config } from "../src/config";
import {
  fullDiskAccessHint, fullDiskAccessStatus, host, isPrivacyDenial, privacyDenialMessage, probes, terminalFullDiskAccessHint,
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

  test("the denial message says which folder and carries the hint", () => {
    const msg = privacyDenialMessage("/Users/me/Documents", "/opt/anpan");
    expect(msg).toContain("macOS is blocking anpan-os from opening /Users/me/Documents");
    expect(msg).toContain(fullDiskAccessHint("/opt/anpan"));
    // The same error also comes from a locked item, so the fix is not offered as certain.
    expect(msg).toMatch(/already has Full Disk Access/);
  });

  test("with Full Disk Access already granted, the message does not send anyone to grant it again", () => {
    const msg = privacyDenialMessage("/Users/me/Documents/x", "/opt/anpan", "granted");
    expect(msg).toContain("/Users/me/Documents/x");
    expect(msg).toMatch(/locked|protected by the system/);
    expect(msg).not.toContain("To fix it");
    expect(msg).not.toContain("/opt/anpan");
  });

  test("the terminal's own advice names the terminal app, not the service", () => {
    const text = terminalFullDiskAccessHint();
    expect(text).toMatch(/terminal/i);
    expect(text).toContain("Full Disk Access");
    expect(text).not.toContain("launchctl");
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

type FilesClient = {
  list:  { get:  (o: unknown) => Promise<{ error: { value: unknown } | null; status: number; data: unknown }> };
  mkdir: { post: (b: unknown, o: unknown) => Promise<{ error: { value: unknown } | null; status: number }> };
};
const files = () => createTestClient().api.files as unknown as FilesClient;

describe("GET /api/files/list", () => {
  test("with Full Disk Access granted, the 403 says the item is locked or system-protected", async () => {
    const docs = join(root, "Documents");
    simulate("darwin", docs);
    const real = probes.tcc;
    probes.tcc = async () => {};
    restores.push(() => { probes.tcc = real; });
    const { error, status } = await files().list.get({ query: { path: docs }, headers: { cookie } });
    expect(status).toBe(403);
    const msg = errMsg(error?.value);
    expect(msg).toContain(docs);
    expect(msg).toMatch(/locked|protected by the system/);
    expect(msg).not.toContain("To fix it");
  });

  test("a folder macOS refuses answers 403 with the Full Disk Access fix, not 'Not found'", async () => {
    const docs = join(root, "Documents");
    simulate("darwin", docs);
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
  test("a refusal from macOS is 403 with the fix, not a bare 500", async () => {
    const target = join(root, "Documents", "new");
    simulate("darwin", target, ["mkdir"]);
    const { error, status } = await files().mkdir.post({ path: target }, { headers: { cookie } });
    expect(status).toBe(403);
    expect(errMsg(error?.value)).toContain("Full Disk Access");
  });
});
