import { api } from "./api";
import { abortableSleep, probeServer } from "./power-flow";
import { RESTART_MS } from "./service-restart";
import type { UpdateStatus } from "../../../lib/web-update";

export type { UpdateStatus };

/**
 * Following "Update now" from the page until the update is installed.
 *
 * The server answers the request as soon as the update has started, and downloads in the
 * background (see lib/web-update): a request that waited for the download was cut off by
 * reverse proxies. So the page asks for the update's status every second, shows how much
 * has arrived, and hands over to the restart wait once the update is installed.
 */

const POLL_MS = 1000;

/**
 * How long to keep asking. The download alone may take ten minutes before the server gives
 * up on it, and the server says so when it does; this is for a server that stops answering.
 */
export const FOLLOW_MS = 12 * 60_000;

/** How the update ended, as far as the page is concerned. */
export type FollowOutcome =
  /** Another process answers, on the version installed: reload once it is there. */
  | { kind: "restart"; before: string }
  /** Installed, with no service to restart it. */
  | { kind: "installed" }
  | { kind: "failed"; error: string };

export interface FollowDeps {
  /** The update's status, or null when the server did not answer. */
  ask?: (signal: AbortSignal) => Promise<UpdateStatus | null>;
  /** The id of the server process answering /api/health, or null when none does. */
  probe?: (signal: AbortSignal) => Promise<string | null>;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
}

async function askStatus(signal: AbortSignal): Promise<UpdateStatus | null> {
  try {
    const { data } = await api.api.system["update-status"].get({
      fetch: { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) },
    });
    return data ?? null;
  } catch {
    return null;   // restarting, or a proxy in between had a moment
  }
}

/**
 * Follow the update whose status is `first` until another process runs the new version, or
 * it has failed, calling `onStatus` with each status seen. Returns null when `signal` aborts.
 *
 * It goes on asking through "restarting" rather than handing over to the restart wait: the
 * process that comes back is checked against the version installed, and a refused restart
 * is the server's own "failed" with its reason.
 */
export async function followUpdate(
  first: UpdateStatus,
  onStatus: (status: UpdateStatus) => void,
  signal: AbortSignal,
  deps: FollowDeps = {},
  withinMs: number = FOLLOW_MS,
  withinRestartMs: number = RESTART_MS,
): Promise<FollowOutcome | null> {
  const { ask = askStatus, probe = probeServer, sleep = abortableSleep, now = Date.now } = deps;
  const before = first.instance;
  const since  = now();

  // The version being installed, once the server has looked the release up.
  let target: string | null = first.version;
  let status: UpdateStatus | null = first;
  // When "restarting" was first seen: from then, the old process has RESTART_MS to go.
  let restartingSince: number | null = null;
  // Whether the old process answered last time, by status or health; false when nothing did.
  let oldAnswered = true;
  for (;;) {
    if (status) {
      // Another process answering means a restart has already happened: this update's, or
      // one by someone else. Only the version it runs tells them apart. When the target was
      // never reported, any version but the one the update started from will do.
      if (status.instance !== before) {
        const updated = target !== null ? status.current === target : status.current !== first.current;
        if (updated) return { kind: "restart", before };
        return {
          kind: "failed",
          error: `anpan-os restarted without this update: it runs v${status.current}${target ? `, not v${target}` : ""}. Try again.`,
        };
      }
      target = status.version ?? target;
      onStatus(status);
      if (status.phase === "restarting") restartingSince ??= now();
      if (status.phase === "installed")  return { kind: "installed" };
      if (status.phase === "failed")     return { kind: "failed", error: status.error ?? "The update failed." };
      // "idle" from the process that was asked: it has not started one, so nothing is coming.
      if (status.phase === "idle")       return { kind: "failed", error: "The server is not updating." };
    }
    // Checked whether or not the status answered: the old process may stay, and stop answering it.
    if (restartingSince !== null && now() - restartingSince >= withinRestartMs) {
      return {
        kind: "failed",
        error: oldAnswered
          ? "The new version is installed, but anpan-os did not restart: it is still running the old process. Restart the anpan-os service on the machine."
          : "The new version is installed, but anpan-os has not come back. Check the service on the machine.",
      };
    }
    if (now() - since >= withinMs) {
      return { kind: "failed", error: "The server stopped reporting on the update. Check anpan-os on the machine." };
    }
    await sleep(POLL_MS, signal);
    if (signal.aborted) return null;
    status = await ask(signal);
    if (signal.aborted) return null;

    // No status: restarting, a proxy's moment, or a new process without the route -- an
    // update to a version older than this page, which answers 404. The last one left the
    // page asking for twelve minutes, its bar stopped short of the end: the download, the
    // install and the restart had all fitted between two asks. Every version answers
    // /api/health, and another process there means the restart has happened. Its version
    // cannot be checked without the status; the reload shows it.
    if (status === null) {
      const seen = await probe(signal);
      if (signal.aborted) return null;
      if (seen !== null && seen !== before) return { kind: "restart", before };
      oldAnswered = seen === before;
    } else {
      oldAnswered = true;   // a new process's status returns above
    }
  }
}

/**
 * Whether a page opened since should follow `status`: an update still under way, or one
 * installed that is restarting or waiting to be restarted. Not one that failed: that was
 * shown to whoever started it, and repeating it at every opening would be noise.
 */
export function worthFollowing(status: UpdateStatus | null | undefined): status is UpdateStatus {
  return status?.phase === "downloading" || status?.phase === "installing"
    || status?.phase === "restarting" || status?.phase === "installed";
}

/** "78.1 of 111.4 MB", or "78.1 MB" when the size is not known. */
export function describeProgress(received: number, total: number | null): string {
  const mb = (n: number) => (n / 1_048_576).toFixed(1);
  return total ? `${mb(received)} of ${mb(total)} MB` : `${mb(received)} MB`;
}
