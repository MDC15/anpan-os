import { api } from "./api";
import { abortableSleep, probeServer } from "./power-flow";

/**
 * Waiting for anpan-os itself to restart, after an update or to apply a restore.
 *
 * That it answers is not the sign: the old process does too, until it stops. Reloading for
 * the first answer showed the old version again. Each process has an id, so this waits for
 * another one.
 */

const POLL_MS = 1000;
/** How long a restart may take once the server has said it will restart. */
export const RESTART_MS = 2 * 60_000;

export interface ServiceRestartDeps {
  /** The id of the server process answering, or null when none does. */
  probe?: (signal: AbortSignal) => Promise<string | null>;
  /** Why the server could not restart itself, or null. */
  failure?: (signal: AbortSignal) => Promise<string | null>;
  reload?: () => void;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
}

async function askFailure(signal: AbortSignal): Promise<string | null> {
  try {
    const { data } = await api.api.system["restart-failure"].get({
      fetch: { signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) },
    });
    return data?.failure ?? null;
  } catch {
    return null;   // it may just have stopped
  }
}

/**
 * Reload the page once a server process other than `before`, the one that was asked to
 * restart and said so in its answer, is there. Returns null then, or
 * when `signal` aborts, and otherwise why it has not happened.
 */
export async function reloadAfterRestart(
  before: string, signal: AbortSignal, deps: ServiceRestartDeps = {}, withinMs: number = RESTART_MS,
): Promise<string | null> {
  const {
    probe   = (s: AbortSignal) => probeServer(s),
    failure = askFailure,
    reload  = () => window.location.reload(),
    sleep   = abortableSleep,
    now     = Date.now,
  } = deps;

  const since = now();
  for (;;) {
    const seen = await probe(signal);
    if (signal.aborted) return null;
    if (seen !== null && seen !== before) {
      reload();
      return null;
    }
    if (seen === before) {
      const reason = await failure(signal);
      if (signal.aborted) return null;
      if (reason) return reason;
    }
    if (now() - since >= withinMs) {
      return seen === null
        ? "it has not come back. Check the service on the machine."
        : "it is still running the old process. Restart the anpan-os service on the machine.";
    }
    await sleep(POLL_MS, signal);
    if (signal.aborted) return null;
  }
}
