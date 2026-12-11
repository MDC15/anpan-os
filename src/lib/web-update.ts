import { INSTANCE_ID } from "./instance";
import {
  UpdateError, downloadVerified, fetchLatestRelease, installBinary, withUpdateLock,
  type LatestRelease,
} from "./self-update";

/**
 * "Update now" in the web UI, run in the background.
 *
 * The request used to wait for the whole download, about 117 MB. Behind a reverse proxy that
 * gives up on a slow answer (Nginx Proxy Manager: 60 seconds), the page reported "Update
 * failed" while the server went on downloading and holding the update lock. So the request
 * now answers as soon as the lock is held, and the page follows the update by asking for
 * its status, which also lets it show the download's progress.
 */

/** Where an update started from the web UI has got to. */
export type UpdatePhase =
  /** None has been asked for since this process started. */
  | "idle"
  /** Looking up the release and downloading it. */
  | "downloading"
  /** Downloaded and verified, being put in place of the binary. */
  | "installing"
  /** Installed; the service has been asked to restart. */
  | "restarting"
  /** Installed, but there is no service to restart: someone has to restart anpan-os. */
  | "installed"
  | "failed";

export interface UpdateStatus {
  phase: UpdatePhase;
  /** The version being installed, once the release has been looked up. */
  version: string | null;
  /** Bytes of the binary received so far. */
  received: number;
  /** The binary's size, when GitHub said so. */
  total: number | null;
  /** Why it failed, when `phase` is "failed". */
  error: string | null;
  /** This server process, so a page can tell when another one has taken over. */
  instance: string;
  /** The version this process runs, so a page can tell a restart that updated from one that did not. */
  current: string;
}

/** The steps, replaceable so tests touch neither GitHub nor a real binary nor the service. */
export interface WebUpdateDeps {
  lookUp: () => Promise<LatestRelease>;
  download: (release: LatestRelease, onProgress: (received: number, total: number | null) => void) => Promise<Uint8Array>;
  install: (bytes: Uint8Array) => Promise<void>;
  /** Runs `fn` holding the update lock; throws UpdateError 409 at once when it is held. */
  withLock: <T>(fn: () => Promise<T>) => Promise<T>;
  /** The service manager's command that restarts anpan-os, or null without a service. */
  restartCommand: () => string[] | null;
  /**
   * Runs that command, and resolves with why it was refused, or null. A restart that works
   * stops this process first, so it never resolves.
   */
  restart: (argv: string[]) => Promise<string | null>;
  /** The version this process runs. */
  currentVersion: string;
}

/** What `start` answers with: the update's status, or why none could start. */
export type StartResult =
  | { ok: true; status: UpdateStatus }
  | { ok: false; httpStatus: number; error: string };

export class WebUpdate {
  private current: Omit<UpdateStatus, "instance" | "current"> = {
    phase: "idle", version: null, received: 0, total: null, error: null,
  };

  /**
   * A start still finding out whether it holds the lock. Asking who holds a refused lock
   * reads it, and a second request in that moment saw "downloading" and was told an update
   * had started when none had; it now waits for the first one's answer.
   */
  private starting: Promise<StartResult> | null = null;

  constructor(private readonly deps: WebUpdateDeps) {}

  /** A copy of where the update stands. */
  status(): UpdateStatus {
    return { ...this.current, instance: INSTANCE_ID, current: this.deps.currentVersion };
  }

  /**
   * Whether an update is under way in this process. Restarting counts: another update begun
   * then would be marked failed by the first one's refused restart.
   */
  get running(): boolean {
    return this.current.phase === "downloading" || this.current.phase === "installing" || this.current.phase === "restarting";
  }

  /**
   * Start an update, and answer once it holds the lock: the download goes on after that.
   *
   * One already running here is answered with its status, so a second click, or a page
   * opened since, follows it rather than being refused. One run by `anpan-os --upgrade`
   * holds the lock in another process and is refused with 409, as before.
   */
  start(): Promise<StartResult> {
    if (this.starting) return this.starting;
    if (this.running) return Promise.resolve({ ok: true, status: this.status() });
    this.starting = this.begin().finally(() => { this.starting = null; });
    return this.starting;
  }

  private async begin(): Promise<StartResult> {
    let holding!: () => void;
    const locked = new Promise<void>(resolve => { holding = resolve; });
    const run = this.deps.withLock(async () => {
      // Only once the lock is held: set before, a page asking in the moment a refused lock
      // was being described saw "downloading" for an update that never started.
      this.current = { phase: "downloading", version: null, received: 0, total: null, error: null };
      holding();
      return this.steps();
    });

    // Whichever comes first: the lock held, or the run over without it (refused, or failed).
    const outcome = await Promise.race([
      locked.then(() => null),
      run.then(() => null, (e: unknown) => e),
    ]);
    if (outcome !== null) {
      if (outcome instanceof UpdateError && outcome.status === 409) {
        // Never got the lock: nothing of this attempt happened, so what was there stays.
        return { ok: false, httpStatus: 409, error: outcome.message };
      }
      // The lock could not be taken at all, such as a directory it cannot write.
      this.fail(outcome);
      return { ok: false, httpStatus: outcome instanceof UpdateError ? outcome.status : 500, error: this.current.error ?? "" };
    }

    // From here on, a failure is reported through the status. The restart is run once the
    // lock is let go: a restart that works stops this process before it could release it.
    run.then(command => (command ? this.restartWith(command) : undefined), (e: unknown) => this.fail(e));
    return { ok: true, status: this.status() };
  }

  /** Look up, download, verify and install. Returns the restart command, or null without one. */
  private async steps(): Promise<string[] | null> {
    const release = await this.deps.lookUp();
    this.current = { ...this.current, version: release.version };

    const bytes = await this.deps.download(release, (received, total) => {
      this.current = { ...this.current, received, total };
    });

    this.current = { ...this.current, phase: "installing" };
    await this.deps.install(bytes);

    const command = this.deps.restartCommand();
    this.current = { ...this.current, phase: command ? "restarting" : "installed" };
    return command;
  }

  /**
   * Restart, and on a refusal say so in the status. Left at "restarting", a page opened
   * later followed it again and showed the refusal again.
   */
  private async restartWith(command: string[]): Promise<void> {
    const refusal = await this.deps.restart(command).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
    if (refusal !== null) {
      this.current = { ...this.current, phase: "failed", error: `The new version is installed, but anpan-os did not restart: ${refusal}` };
    }
  }

  private fail(e: unknown): void {
    const message = e instanceof Error ? e.message : String(e);
    if (!(e instanceof UpdateError)) console.error("[update] failed:", e);
    this.current = { ...this.current, phase: "failed", error: message };
  }
}

/** The real steps, as `anpan-os --upgrade` runs them. */
export function realWebUpdateDeps(
  currentVersion: string,
  restartCommand: () => string[] | null,
  restart: (argv: string[]) => Promise<string | null>,
): WebUpdateDeps {
  return {
    lookUp:   () => fetchLatestRelease(),
    download: (release, onProgress) => downloadVerified(release, onProgress),
    install:  bytes => installBinary(bytes),
    withLock: fn => withUpdateLock(fn),
    restartCommand,
    restart,
    currentVersion,
  };
}
