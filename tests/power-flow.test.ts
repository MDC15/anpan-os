/**
 * Following a restart or shutdown from the browser. The command, the probes, the clock and
 * the reload are all fakes: nothing here can restart or shut down the machine it runs on.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  probeServer, runPowerFlow, sendPowerCommand, START_SLOW_MS, STOP_SLOW_MS,
  type CommandResult, type PowerAction, type PowerStatus,
} from "../src/public/app/lib/power-flow";
import { createApp } from "../src/app";
import { TEST_JWT } from "./helpers";

/**
 * Run the flow against a server that answers the probes as listed: an id, or null for no
 * answer. The first is the probe before the command; the last repeats, until `stopWhen`.
 * Returns the steps reported, repeats left out, and how often the page reloaded.
 */
async function follow(
  action: PowerAction,
  probes: Array<string | null>,
  { command = { kind: "ok" }, stopWhen = () => false }: {
    command?: CommandResult; stopWhen?: (status: PowerStatus) => boolean;
  } = {},
) {
  const abort = new AbortController();
  const steps: string[] = [];
  let clock = 0, probed = 0, reloads = 0, commands = 0;
  let last: PowerStatus | null = null;
  await runPowerFlow(action, abort.signal, {
    onStatus: status => {
      last = status;
      const step = status.phase + ("slow" in status && status.slow ? " (slow)" : "");
      if (steps.at(-1) !== step) steps.push(step);
      if (stopWhen(status)) abort.abort();
    },
    sendCommand: async () => { commands++; return command; },
    probe:  async () => {
      if (probed > 5000) throw new Error("the flow never ended");
      return probes[Math.min(probed++, probes.length - 1)]!;
    },
    reload: () => { reloads++; },
    sleep:  async ms => { clock += ms; },
    now:    () => clock,
  });
  return { steps, reloads, commands, probed, clock, last: last as PowerStatus | null };
}

describe("shutdown", () => {
  test("waits until the server is gone, then says so and never reloads", async () => {
    const r = await follow("shutdown", ["a", "a", "a", null, null, null]);
    expect(r.steps).toEqual(["stopping", "offline"]);
    expect(r.reloads).toBe(0);
    expect(r.commands).toBe(1);
  });

  test("a short network drop is not taken for the machine being off", async () => {
    const r = await follow("shutdown", ["a", null, null, "a", null, null, "a", null, null, null]);
    expect(r.steps).toEqual(["stopping", "offline"]);
    expect(r.probed).toBe(10);
  });
});

test("the service starting again during a shutdown does not reload the page", async () => {
  const r = await follow("shutdown", ["a", "b", null, null, null]);
  expect(r.steps).toEqual(["stopping", "offline"]);
  expect(r.reloads).toBe(0);
});

describe("restart", () => {
  test("waits for the server to go, then for it to come back, then reloads once", async () => {
    const r = await follow("restart", ["a", "a", null, null, null, null, "b"]);
    expect(r.steps).toEqual(["stopping", "waiting", "reloading"]);
    expect(r.reloads).toBe(1);
  });

  test("the same server answering again is not a restart: the network dropped", async () => {
    const r = await follow("restart", ["a", null, null, null, "a", "a", null, null, null, "b"]);
    expect(r.steps).toEqual(["stopping", "waiting", "stopping", "waiting", "reloading"]);
    expect(r.reloads).toBe(1);
  });

  test("a restart too fast to be seen going down still reloads", async () => {
    const r = await follow("restart", ["a", "a", "b"]);
    expect(r.steps).toEqual(["stopping", "reloading"]);
    expect(r.reloads).toBe(1);
  });

  test("a failed check before the command does not stop it being followed", async () => {
    const r = await follow("restart", [null, "a", "a", null, null, null, "b"]);
    expect(r.steps).toEqual(["stopping", "waiting", "reloading"]);
    expect(r.commands).toBe(1);
  });
});

describe("a machine that does not do as it said", () => {
  test("one that never goes down is reported after a minute, still being watched", async () => {
    const r = await follow("restart", ["a"], { stopWhen: s => s.phase === "stopping" && s.slow });
    expect(r.steps).toEqual(["stopping", "stopping (slow)"]);
    expect(r.clock).toBeGreaterThanOrEqual(STOP_SLOW_MS);
    expect(r.clock).toBeLessThan(STOP_SLOW_MS + 5000);
  });

  test("one that never comes back is reported after five minutes", async () => {
    const r = await follow("restart", ["a", null], { stopWhen: s => s.phase === "waiting" && s.slow });
    expect(r.steps).toEqual(["stopping", "waiting", "waiting (slow)"]);
    expect(r.clock).toBeGreaterThanOrEqual(START_SLOW_MS);
  });

  test("one that was slow but came back still reloads the page", async () => {
    const r = await follow("restart", ["a", ...Array<null>(400).fill(null), "b"]);
    expect(r.steps).toEqual(["stopping", "waiting", "waiting (slow)", "reloading"]);
    expect(r.reloads).toBe(1);
  });
});

describe("a command that was refused or lost", () => {
  test("a refusal is shown with its reason, and nothing is waited for", async () => {
    const r = await follow("restart", ["a"], { command: { kind: "refused", reason: "Requires root" } });
    expect(r.last).toEqual({ phase: "error", reason: "Requires root" });
    expect(r.probed).toBe(1);
    expect(r.reloads).toBe(0);
  });

  test("an answer cut off by the machine going down is not an error", async () => {
    const r = await follow("restart", ["a", null, null, null, "b"], { command: { kind: "lost", reason: "Failed to fetch" } });
    expect(r.steps).toEqual(["stopping", "waiting", "reloading"]);
  });

  test("a lost answer is still followed while the server takes its time to stop", async () => {
    const r = await follow("restart", ["a", ...Array<string>(30).fill("a"), null, null, null, "b"], { command: { kind: "lost", reason: "Connection reset" } });
    expect(r.steps).toEqual(["stopping", "waiting", "reloading"]);
    expect(r.reloads).toBe(1);
  });

  test("a lost answer from a server that stays up is reported as one, not as accepted", async () => {
    const r = await follow("shutdown", ["a"], {
      command: { kind: "lost", reason: "Connection reset" },
      stopWhen: s => s.phase === "stopping" && s.slow,
    });
    expect(r.last).toEqual({ phase: "stopping", slow: true, answered: false });
  });

  test("a server out of reach is sent nothing, and not taken for a machine that shut down", async () => {
    const r = await follow("shutdown", [null]);
    expect(r.steps).toEqual(["stopping", "error"]);
    expect(r.commands).toBe(0);
  });
});

test("aborting stops the watching without a reload", async () => {
  const r = await follow("restart", ["a", null, null, null, "b"], { stopWhen: s => s.phase === "waiting" });
  expect(r.steps).toEqual(["stopping", "waiting"]);
  expect(r.reloads).toBe(0);
});

describe("sendPowerCommand", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });
  const answer = (fn: () => Promise<Response>) => { globalThis.fetch = fn as unknown as typeof fetch; };

  test("tells anpan-os's own refusal from an answer that never came", async () => {
    answer(async () => Response.json({ ok: true }));
    expect(await sendPowerCommand("restart")).toEqual({ kind: "ok" });

    answer(async () => Response.json({ error: "systemctl reboot refused: inhibited" }, { status: 502 }));
    expect(await sendPowerCommand("restart")).toEqual({ kind: "refused", reason: "systemctl reboot refused: inhibited" });

    // A reverse proxy's page for a server that went down before it answered.
    answer(async () => new Response("<h1>Bad Gateway</h1>", { status: 502, headers: { "content-type": "text/html" } }));
    expect(await sendPowerCommand("shutdown")).toEqual({ kind: "lost", reason: "HTTP 502" });

    answer(async () => { throw new TypeError("Failed to fetch"); });
    expect(await sendPowerCommand("shutdown")).toEqual({ kind: "lost", reason: "Failed to fetch" });
  });
});

describe("probeServer", () => {
  const { signal } = new AbortController();

  test("reads the id the real health route reports, the same on every call", async () => {
    const app = createApp(TEST_JWT);
    const ask = () => probeServer(signal, (path, init) => app.handle(new Request(`http://localhost${path}`, init)));
    const id = await ask();
    expect(id).toBeString();
    expect(await ask()).toBe(id);
  });

  test("anything but the server's own answer counts as no answer", async () => {
    expect(await probeServer(signal, async () => new Response("bad gateway", { status: 502 }))).toBeNull();
    expect(await probeServer(signal, async () => new Response("<h1>Starting</h1>"))).toBeNull();
    expect(await probeServer(signal, async () => Response.json({ status: "ok" }))).toBeNull();
    expect(await probeServer(signal, async () => { throw new TypeError("Failed to fetch"); })).toBeNull();
  });
});
