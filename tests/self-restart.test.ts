import { test, expect, describe, spyOn, beforeAll, afterAll } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { spawnPower } from "../src/lib/power";
import type { PowerProcess } from "../src/lib/power";
import { SelfRestart, selfRestart } from "../src/lib/self-restart";
import { reloadAfterRestart } from "../src/public/app/lib/service-restart";
import { TEST_JWT, loginAs } from "./helpers";

/**
 * anpan-os restarting itself, after "Update now" and to apply a restore. The command was
 * started as `void Bun.$`…``, which never runs it: a Bun shell command starts only once
 * something waits for it. The update was installed, the old process went on, and the page
 * reloaded from that process and showed the old version.
 */

const quiet = [spyOn(console, "log").mockImplementation(() => {}), spyOn(console, "error").mockImplementation(() => {})];
afterAll(() => { for (const q of quiet) q.mockRestore(); });

const ended = (code: number, stderr = ""): PowerProcess => ({
  exited: Promise.resolve(code),
  stdout: new Response("").body!,
  stderr: new Response(stderr).body!,
});

describe("SelfRestart", () => {
  test("really runs the command, after the caller had time to answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anpan-restart-"));
    const mark = join(dir, "ran");
    const done = new SelfRestart(spawnPower, 30).request(["touch", mark]);
    await Bun.sleep(5);
    expect(existsSync(mark)).toBe(false);
    await done;
    expect(existsSync(mark)).toBe(true);
    rmSync(dir, { recursive: true });
  });

  test("keeps why it was refused, until the next try", async () => {
    let answer = ended(5, "Unit anpan-os.service not found.");
    const restart = new SelfRestart(() => answer, 0);
    expect(restart.failure).toBeNull();
    await restart.request(["systemctl", "restart", "anpan-os"]);
    expect(restart.failure).toBe("systemctl restart anpan-os refused: Unit anpan-os.service not found.");
    answer = ended(0);
    await restart.request(["systemctl", "restart", "anpan-os"]);
    expect(restart.failure).toBeNull();
  });

  test("an earlier request's late refusal does not count for the latest one", async () => {
    const slow = Promise.withResolvers<number>();
    const answers = [{ ...ended(1, "too late"), exited: slow.promise }, ended(0)];
    const restart = new SelfRestart(() => answers.shift()!, 0);
    const first = restart.request(["a"]);
    await Bun.sleep(5);
    expect(await restart.request(["b"])).toBeNull();
    slow.resolve(1);
    // Its own refusal still reaches whoever asked for it (an update), and only `failure` forgets it.
    expect(await first).toBe("a refused: too late");
    expect(restart.failure).toBeNull();
  });

  test("a command that cannot be started is a refusal too, not an unhandled error", async () => {
    const restart = new SelfRestart(spawnPower, 0);
    await restart.request(["/nonexistent/systemctl"]);
    expect(restart.failure).toContain("could not be run");
  });
});

test("no shell command is started without waiting for it", async () => {
  // `void Bun.$`…`` does nothing at all. Bun.spawn starts a program that is not waited for.
  const found: string[] = [];
  for await (const file of new Bun.Glob("src/**/*.{ts,tsx}").scan(".")) {
    const lines = (await Bun.file(file).text()).split("\n");
    lines.forEach((line, i) => {
      if (/^\s*(?:if \(.*\)\s*)?(?:void\s+)?(?:Bun\.)?\$`/.test(line) && !/[,)]\s*$|=>\s*$/.test(lines[i - 1] ?? "")
        && !/`.*,\s*$/.test(line)) found.push(`${file}:${i + 1}`);
    });
  }
  expect(found).toEqual([]);
});

describe("GET /api/system/restart-failure", () => {
  const app = createApp(TEST_JWT);
  let cookie: string;
  beforeAll(async () => { cookie = await loginAs(); });

  test("tells a signed-in page why there was no restart", async () => {
    const get = (headers: Record<string, string>) => app.handle(new Request("http://localhost/api/system/restart-failure", { headers }));
    expect((await get({})).status).toBe(401);
    expect(await (await get({ cookie })).json()).toEqual({ failure: null });
    const spawn = selfRestart.spawn;
    try {
      selfRestart.spawn = () => ended(1, "Access denied");
      await selfRestart.request(["systemctl", "restart", "anpan-os"]);
      expect(await (await get({ cookie })).json()).toEqual({ failure: "systemctl restart anpan-os refused: Access denied" });
    } finally {
      selfRestart.spawn = () => ended(0);
      await selfRestart.request(["systemctl", "restart", "anpan-os"]);   // forgets the failure
      selfRestart.spawn = spawn;
    }
  });
});

describe("reloadAfterRestart", () => {
  /** Runs it against a server that answers `seen[i]` at second i, then its last answer for good. */
  async function follow(seen: (string | null)[], options: { failureAt?: number; abortAt?: number } = {}) {
    let second = 0, reloads = 0;
    const controller = new AbortController();
    const problem = await reloadAfterRestart("old", controller.signal, {
      probe: async () => (second < seen.length ? seen[second]! : seen.at(-1)!),
      failure: async () => (options.failureAt !== undefined && second >= options.failureAt ? "systemctl refused" : null),
      reload: () => { reloads++; },
      sleep: async () => { second++; if (second === options.abortAt) controller.abort(); },
      now: () => second * 1000,
    });
    return { problem, reloads, second };
  }

  test("waits for a new process: the old one answering is not a restart", async () => {
    expect(await follow(["old", "old", "old", null, null, "new"])).toEqual({ problem: null, reloads: 1, second: 5 });
  });

  test("a restart too quick to be seen going down counts", async () => {
    expect(await follow(["old", "new"])).toMatchObject({ problem: null, reloads: 1 });
  });

  test("says what the server was told when it could not restart", async () => {
    expect(await follow(["old"], { failureAt: 2 })).toEqual({ problem: "systemctl refused", reloads: 0, second: 2 });
  });

  test("gives up after two minutes, and says whether the old process is still there", async () => {
    const stuck = await follow(["old"]);
    expect(stuck).toMatchObject({ reloads: 0, second: 120 });
    expect(stuck.problem).toContain("still running the old process");
    expect((await follow(["old", null])).problem).toContain("has not come back");
  });

  test("leaving the page stops it", async () => {
    expect(await follow(["old", "old", "old", "new"], { abortAt: 2 })).toEqual({ problem: null, reloads: 0, second: 2 });
  });
});
