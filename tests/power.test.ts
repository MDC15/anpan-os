/**
 * Reading a reboot or power-off command's answer. Only fake processes run here: the real
 * spawner is never passed, so no test can restart or shut down the machine it runs on.
 */
import { describe, expect, test } from "bun:test";
import { hasPowerCommand, runPowerCommand, type PowerProcess } from "../src/lib/power";
import { LaunchdServiceProvider, SystemdServiceProvider } from "../src/lib/providers/service";

/** A fake process that exits with `code` after `afterMs`, having written `stderr`. */
function fake(code: number | null, stderr = "", afterMs = 0): () => PowerProcess {
  return () => ({
    // null: never exits, like a reboot that is under way.
    exited: code === null ? new Promise<number>(() => {}) : Bun.sleep(afterMs).then(() => code),
    stdout: new Response("").body!,
    stderr: new Response(stderr).body!,
  });
}

describe("runPowerCommand", () => {
  test("a command that exits 0 went ahead", async () => {
    expect(await runPowerCommand(["systemctl", "reboot"], fake(0))).toEqual({ ok: true });
  });

  test("a command still running after the wait is taken as going ahead", async () => {
    expect(await runPowerCommand(["systemctl", "reboot"], fake(null), 20)).toEqual({ ok: true });
  });

  test("a refusal comes back with the command's own reason", async () => {
    const result = await runPowerCommand(
      ["systemctl", "reboot"],
      fake(1, 'Operation inhibited by "gnome-session" (PID 1234), reason is "user session".\n'),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("systemctl reboot refused");
      expect(result.error).toContain("Operation inhibited");
    }
  });

  test("a refusal with nothing to say names its exit code", async () => {
    const result = await runPowerCommand(["shutdown", "-r", "now"], fake(3));
    expect(result).toEqual({ ok: false, error: "shutdown -r now refused: exit code 3" });
  });
});

describe("hasPowerCommand", () => {
  test("true for a program the host has", () => {
    expect(hasPowerCommand(["sh", "-c", "true"])).toBe(true);
  });

  test("false for one it does not have, and for no command at all", () => {
    expect(hasPowerCommand(["anpan-no-such-program"])).toBe(false);
    expect(hasPowerCommand([])).toBe(false);
    expect(hasPowerCommand(null)).toBe(false);
  });

  test("a Mac needs shutdown, not systemctl", () => {
    expect(new LaunchdServiceProvider().rebootCommand()).toEqual(["shutdown", "-r", "now"]);
    expect(new LaunchdServiceProvider().poweroffCommand()).toEqual(["shutdown", "-h", "now"]);
    expect(new SystemdServiceProvider().rebootCommand()).toEqual(["systemctl", "reboot"]);
  });

  test.if(process.platform === "darwin")("a real Mac has it", () => {
    expect(hasPowerCommand(new LaunchdServiceProvider().rebootCommand())).toBe(true);
  });
});
