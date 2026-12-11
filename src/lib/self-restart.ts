import { runPowerCommand, spawnPower } from "./power";
import type { PowerSpawner } from "./power";

/**
 * Restarting anpan-os from inside anpan-os: after an update, and to apply a system restore.
 *
 * The command stops the process that runs it, so the request that asked for it is answered
 * first and the command started a moment later. Whoever asked then watches for a new process
 * (`instance` in /api/health). A refusal cannot be in that answer, so it is kept here for
 * them to ask for.
 */

/** Long enough for the answer to leave, short enough not to notice. */
const ANSWER_FIRST_MS = 250;

export class SelfRestart {
  private refusal: string | null = null;
  /** Counts requests: an earlier one's late refusal is not the latest one's. */
  private latest = 0;

  /** `spawn` is public so the test preload can replace it: no test may restart a service. */
  constructor(public spawn: PowerSpawner, private readonly delayMs: number = ANSWER_FIRST_MS) {}

  /** Why the last restart asked for did not happen, or null. */
  get failure(): string | null { return this.refusal; }

  /**
   * Run `argv`, the service manager's restart command, once the caller has answered.
   * Resolves with why this request was refused, or null; in a restart that works, this
   * process is gone before it resolves. Its own refusal, not `failure`: a restart asked for
   * meanwhile, by the Backups page, replaces that.
   */
  async request(argv: string[]): Promise<string | null> {
    const mine = ++this.latest;
    this.refusal = null;
    console.log(`[restart] requested: ${argv.join(" ")}`);
    await Bun.sleep(this.delayMs);
    let refusal: string | null = null;
    try {
      const result = await runPowerCommand(argv, this.spawn);
      if (!result.ok) refusal = result.error;
    } catch (e) {
      // Such as a command that is not installed.
      refusal = `${argv.join(" ")} could not be run: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (refusal === null) return null;
    console.error(`[restart] ${refusal}`);
    if (mine === this.latest) this.refusal = refusal;
    return refusal;
  }
}

export const selfRestart = new SelfRestart(spawnPower);
