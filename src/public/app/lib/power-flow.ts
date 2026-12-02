import { api } from "./api";

/**
 * Following a restart or shutdown of the machine from the browser: send the command, watch
 * the server go away and, for a restart, come back, then reload the page.
 *
 * "It stopped answering" and "it answers" are not enough on their own: a Wi-Fi drop looks
 * like the first, and the second is just as true of the server that has not gone down yet.
 * Each server process has an id, which /api/health reports, so the page reloads only for a
 * process other than the one it sent the command to.
 */

export type PowerAction = "restart" | "shutdown";

/** Where a restart or shutdown stands. `slow`: longer than it should take; still watching. */
export type PowerStatus =
  | { phase: "stopping"; slow: boolean }
  | { phase: "offline" }
  | { phase: "waiting"; slow: boolean }
  | { phase: "reloading" }
  | { phase: "error"; reason: string };

/** The server's answer to the command; "lost" when the connection gave none. */
export type CommandResult =
  | { kind: "ok" }
  | { kind: "refused"; reason: string }
  | { kind: "lost"; reason: string };

/** What the flow needs from outside; tests pass fakes for all of it. */
export interface PowerFlowDeps {
  onStatus: (status: PowerStatus) => void;
  sendCommand?: (action: PowerAction) => Promise<CommandResult>;
  /** The id of the server process answering, or null when none does. */
  probe?: (signal: AbortSignal) => Promise<string | null>;
  reload?: () => void;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
}

const POLL_MS = 1000;
const PROBE_TIMEOUT_MS = 2000;
/** The server answers within 10 s (POWER_ANSWER_MS in lib/power); after this it never will. */
const COMMAND_TIMEOUT_MS = 15_000;
/** Failed probes in a row before the server counts as gone. */
const DOWN_AFTER = 3;
/** Answers in a row, after a lost command, before it counts as never having arrived. */
const UP_AFTER_LOST = 5;
/** A machine still up this long after accepting the command is worth a word. */
export const STOP_SLOW_MS = 60_000;
/** The same for one that has not come back. */
export const START_SLOW_MS = 5 * 60_000;

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * The id of the server process answering /api/health (no sign-in needed), or null when none
 * does. A deadline, because a machine that is off drops packets rather than refusing them.
 * A reverse proxy's error page is not an answer: the body has to be the server's own.
 */
export async function probeServer(signal: AbortSignal, fetchFn: FetchLike = fetch): Promise<string | null> {
  try {
    const res = await fetchFn("/api/health", {
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]),
    });
    if (!res.ok) return null;
    const body = await res.json() as { instance?: unknown } | null;
    return typeof body?.instance === "string" ? body.instance : null;
  } catch {
    return null;
  }
}

/**
 * Send the command. Only an answer from anpan-os itself is a refusal: a dropped connection,
 * or a proxy's 502 for a server that went down before answering, may mean it worked.
 */
export async function sendPowerCommand(action: PowerAction): Promise<CommandResult> {
  try {
    const options = { fetch: { signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS) } };
    const { error, response } = action === "restart"
      ? await api.api.system.restart.post(undefined, options)
      : await api.api.system.shutdown.post(undefined, options);
    if (!error) return { kind: "ok" };
    const value: unknown = error.value;
    const said = typeof value === "object" && value !== null && "error" in value && typeof value.error === "string"
      ? value.error : null;
    if (said !== null) return { kind: "refused", reason: said };
    // Eden gives no response when the request itself failed.
    if (!response) return { kind: "lost", reason: value instanceof Error ? value.message : "no answer" };
    return { kind: response.status < 500 ? "refused" : "lost", reason: `HTTP ${response.status}` };
  } catch (e) {
    return { kind: "lost", reason: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Restart or shut down the machine and report each step through `onStatus`, until it is
 * off, the page reloads, the command is refused, or `signal` aborts. Aborting only stops
 * the watching; the machine carries on.
 */
export async function runPowerFlow(action: PowerAction, signal: AbortSignal, deps: PowerFlowDeps): Promise<void> {
  const {
    onStatus,
    sendCommand = sendPowerCommand,
    probe  = (s: AbortSignal) => probeServer(s),
    reload = () => window.location.reload(),
    sleep  = abortableSleep,
    now    = Date.now,
  } = deps;

  onStatus({ phase: "stopping", slow: false });
  // Reach the server first: its id is what a restart is recognised by, and a command sent
  // while it is out of reach could not be told from one that worked.
  let before = await probe(signal);
  for (let tries = 1; before === null && tries < DOWN_AFTER && !signal.aborted; tries++) {
    await sleep(POLL_MS, signal);
    before = await probe(signal);
  }
  if (signal.aborted) return;
  if (before === null) return onStatus({ phase: "error", reason: "The server cannot be reached, so nothing was sent to it." });

  const command = await sendCommand(action);
  if (signal.aborted) return;
  if (command.kind === "refused") return onStatus({ phase: "error", reason: command.reason });

  const sentAt = now();
  let downSince: number | null = null;  // set once the server counts as gone
  let failures = 0;
  let answersAfterLost = 0;

  for (; !signal.aborted; await sleep(POLL_MS, signal)) {
    const seen = await probe(signal);
    if (signal.aborted) return;

    if (seen === null) {
      failures++;
      answersAfterLost = 0;
      if (downSince === null && failures >= DOWN_AFTER) {
        if (action === "shutdown") return onStatus({ phase: "offline" });
        downSince = now();
      }
    } else {
      failures = 0;
      // A new process: the machine restarted, perhaps too fast to be seen going down. During
      // a shutdown it is only the service starting again, and the machine is still going.
      if (action === "restart" && seen !== before) {
        onStatus({ phase: "reloading" });
        return reload();
      }
      // The same process: it never went down, the network did.
      downSince = null;
      if (command.kind === "lost" && ++answersAfterLost >= UP_AFTER_LOST) {
        return onStatus({ phase: "error", reason: `The server is still running and did not answer the request (${command.reason})` });
      }
    }

    onStatus(downSince === null
      ? { phase: "stopping", slow: now() - sentAt >= STOP_SLOW_MS }
      : { phase: "waiting",  slow: now() - downSince >= START_SLOW_MS });
  }
}
