/**
 * Running a reboot or power-off command and reading its answer.
 *
 * `systemctl reboot` returns as soon as the shutdown is queued, and refuses with a reason
 * (an inhibitor lock, a polkit rule, a job already running) when it will not. The routes
 * used to run it fire-and-forget and answer "ok" regardless, so a refusal looked like a
 * button that did nothing. This waits for the answer, briefly: a command still running
 * after that is taken as the machine going down.
 */

/** What starting a process returns, as far as this needs it. */
export interface PowerProcess {
  exited: Promise<number>;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
}

/** Starts the command. The route passes Bun.spawn; tests pass a fake, never the real thing. */
export type PowerSpawner = (argv: string[]) => PowerProcess;

/** How long the command has to answer before it is taken as going ahead. */
export const POWER_ANSWER_MS = 10_000;

/**
 * Run `argv` and say whether it went ahead: `{ ok: true }`, or the refusal with the
 * command's own words.
 */
export async function runPowerCommand(
  argv: string[],
  spawn: PowerSpawner,
  waitMs: number = POWER_ANSWER_MS,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const proc = spawn(argv);
  const code = await Promise.race([proc.exited, Bun.sleep(waitMs).then(() => null)]);
  if (code === null || code === 0) return { ok: true };

  const stderr = (await new Response(proc.stderr).text()).trim();
  const output = stderr || (await new Response(proc.stdout).text()).trim();
  const detail = output.split("\n").slice(-3).join(" ") || `exit code ${code}`;
  return { ok: false, error: `${argv.join(" ")} refused: ${detail}` };
}

/**
 * Whether the host has the program `argv` starts with. False for a Linux without systemd,
 * such as a container, where the menu would only offer a command that fails.
 */
export function hasPowerCommand(argv: string[] | null): boolean {
  return !!argv?.[0] && Bun.which(argv[0]) !== null;
}

/** The real spawner. */
export const spawnPower: PowerSpawner = argv =>
  Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
