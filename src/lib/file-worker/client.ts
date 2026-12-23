/**
 * The server's side of a file worker: deciding who does a piece of file work, starting the
 * worker as that user, and relaying its progress, commit and outcome.
 *
 * See docs/per-user-worker.md for the design.
 */
import { join, resolve } from "node:path";
import { JobError } from "../jobs";
import { EnvFileError, type Recovery } from "../env-files";
import { currentIdentity, lookupIdentity, SYSTEM_PATH } from "./identity";
import {
  encodeLine, parseWorkerMessage, readLines,
  type Identity, type ParentMessage, type WorkerHello, type WorkerMessage, type WorkerRequest,
} from "./protocol";

/**
 * When a worker is used. Changed only by tests.
 *
 * - `auto`: when this process is root and the folder belongs to someone else.
 * - `always`: also when this process is not root, as itself. Only for tests, which run as
 *   an ordinary user and so cannot switch users, to run the real worker and its protocol.
 */
export const fileWorkerPolicy: { mode: "auto" | "always" } = { mode: "auto" };

/** The owner of a folder, as a stat of it gives. */
export interface FolderOwner {
  uid: number;
  gid: number;
}

/**
 * Who should do file work in a folder owned by `owner`: a worker as that identity, or null
 * for this process.
 *
 * Not root: there is nothing to drop, and the kernel already holds this process to its own
 * rights. Root, in a folder of root's: this process, as before (the caller keeps that path
 * safe). Root, in anyone else's folder: a worker as its owner.
 */
export async function workerIdentityFor(owner: FolderOwner): Promise<Identity | null> {
  const euid = process.geteuid?.();
  if (euid === undefined) return null;
  if (euid !== 0) return fileWorkerPolicy.mode === "always" ? currentIdentity() : null;
  if (owner.uid === 0) return null;
  return lookupIdentity(owner.uid, owner.gid);
}

/** Whether this code runs from a compiled anpan-os binary rather than from source. */
function isCompiled(): boolean {
  return import.meta.path.startsWith("/$bunfs/");
}

/**
 * The command that starts a worker, and the folder it starts in.
 *
 * Compiled, it is this very binary (process.execPath) with --file-worker, started in "/", a
 * folder every user may enter: the binary is installed world-executable, and reads neither
 * .env nor bunfig.toml from where it starts (see build.ts). From source it is Bun running
 * src/index.ts from the project folder, where the code reads package.json, told not to load
 * a .env: the project's .env would otherwise hand the server's own settings to the worker.
 */
export function workerCommand(): { argv: string[]; cwd: string } {
  if (isCompiled()) return { argv: [process.execPath, "--file-worker"], cwd: "/" };
  const project = resolve(import.meta.dir, "../../..");
  return { argv: [process.execPath, "--no-env-file", join(project, "src", "index.ts"), "--file-worker"], cwd: project };
}

/**
 * The full command line for a worker as `who`, and whether the worker must drop to `who`
 * itself.
 *
 * Linux: setpriv (util-linux) sets the uid, gid and exactly `who`'s supplementary groups,
 * with no_new_privs, and only then runs the worker, so no line of it ever runs as root.
 * macOS has no setpriv; the worker starts as root and drops to `who` before it reads
 * anything but its first line (see dropTo). Not root (tests): no change at all.
 */
/**
 * A worker that could not be started at all (no setpriv, an unsupported platform, not root):
 * nothing was asked of the file, so nothing was written. Kept apart from other failures so a
 * caller does not take it for a write that may have stopped part way and try to put back
 * what was never changed.
 */
export class WorkerUnavailableError extends JobError {}

/**
 * A worker that started and said it did nothing: it was not given a request it understands,
 * or is not the user it was meant to be. No operation ran, so no file was touched, and, like
 * an unavailable worker, it is no reason to put anything back: that could undo an earlier
 * save that stands.
 */
export class WorkerRefusalError extends JobError {}

export function launchCommand(who: Identity): { argv: string[]; cwd: string; drop: boolean } {
  const { argv: worker, cwd } = workerCommand();
  const me = process.geteuid?.();
  if (me !== 0) {
    if (who.uid !== me) throw new WorkerUnavailableError(`anpan-os is not running as root, so it cannot work as uid ${who.uid}`);
    return { argv: worker, cwd, drop: false };
  }
  if (process.platform === "darwin") return { argv: worker, cwd, drop: true };
  if (process.platform !== "linux") throw new WorkerUnavailableError(`Working as another user is not supported on ${process.platform}`);
  const setpriv = Bun.which("setpriv", { PATH: SYSTEM_PATH });
  if (!setpriv) {
    throw new WorkerUnavailableError(
      "This folder belongs to another user, and anpan-os works in it as that user, which needs setpriv "
      + "(util-linux; on Alpine: apk add setpriv). Install it and try again.",
    );
  }
  const groups = who.groups.length > 0 ? `--groups=${who.groups.join(",")}` : "--clear-groups";
  return {
    argv: [setpriv, `--reuid=${who.uid}`, `--regid=${who.gid}`, groups, "--no-new-privs", "--", ...worker],
    cwd,
    drop: false,
  };
}

/**
 * The environment a worker gets: nothing of the server's own. Secrets, RUNTIME_CONFIG_DIR
 * and the rest stay with the server; the worker needs none of them.
 */
function workerEnv(): Record<string, string> {
  return { PATH: SYSTEM_PATH, HOME: "/", LANG: "C.UTF-8" };
}

/** What a worker reports to while it runs. */
export interface WorkerHost {
  step?(text: string): void;
  log?(text: string): void;
  /** Pass the job's commit point; throws when the job was cancelled first. */
  commit?(): void | Promise<void>;
  /** Aborted to cancel the operation. */
  signal?: AbortSignal;
  /** Kill the worker after this long, for operations that must be quick. */
  timeoutMs?: number;
}

/**
 * How long a worker may take in the two stretches nothing else bounds. Changed only by tests.
 *
 * - `cancelGraceMs`: a cancelled worker's time to stop on its own before it is killed.
 *   Usually it stops at its next check; this covers a worker stopped by its user (who can
 *   signal it), which would otherwise hold the one archive job slot for good.
 * - `postCommitMs`: a worker's time to finish once it has passed the commit point. A
 *   cancel is refused from then on, so without this a worker its user stopped while it
 *   published would hold the slot for every user indefinitely. Publishing is a rename or a
 *   link in the same folder, so this is generous.
 * - `drainGraceMs`: how long what a worker wrote may still be read once it has exited. Its
 *   output ends with it, unless a process it started holds the pipe open; then the read is
 *   given up, so that process cannot hold the call (and the archive job slot) for ever.
 */
export const workerTimings = { cancelGraceMs: 30_000, postCommitMs: 5 * 60_000, drainGraceMs: 5_000 };

/** The worker's error as the error the in-process code would have thrown. */
function asError(message: Extract<WorkerMessage, { type: "error" }>): Error {
  if (message.kind === "job") return new JobError(message.message);
  if (message.kind === "refused") return new WorkerRefusalError(message.message);
  if (message.kind === "env") return new EnvFileError(message.message, message.status ?? 422);
  return new Error(message.message);
}

/** What a worker's final `result` carried. */
export interface WorkerReply {
  /** The path an archive operation made; null for an env file operation. */
  path: string | null;
  /** What a `recover-env` found and did. */
  recovery: Recovery | null;
  /** What a `read-env` read. */
  content: string | null;
}

/**
 * Run `request` in a worker as `who`, relaying its steps and log to `host`. Resolves with
 * the worker's result (a path, or null), or rejects with its error. A worker that exits
 * without either, says something malformed, or overruns `host.timeoutMs` fails the call.
 */
export async function runInWorker(who: Identity, request: WorkerRequest, host: WorkerHost = {}): Promise<string | null> {
  return (await runWorker(who, request, host)).path;
}

/** {@link runInWorker}, with everything the worker's result carried. */
export async function runWorker(who: Identity, request: WorkerRequest, host: WorkerHost = {}): Promise<WorkerReply> {
  const { argv, cwd, drop } = launchCommand(who);
  const hello: WorkerHello = { as: who, drop, request };
  const proc = (() => {
    try {
      return Bun.spawn(argv, {
        cwd,
        env: workerEnv(),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (err) {
      // Thrown before any process exists (out of file descriptors, a command that cannot be
      // run): nothing was asked of any file. A worker that started and then failed is
      // another matter, as it may have changed the file before it did.
      throw new WorkerUnavailableError(`The file worker could not be started: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  })();

  const send = (message: ParentMessage) => {
    // The worker may have exited already; nothing is waiting for the message then.
    try {
      proc.stdin.write(encodeLine(message));
      proc.stdin.flush();
    } catch { /* closed */ }
  };
  proc.stdin.write(encodeLine(hello));
  proc.stdin.flush();

  let outcome: WorkerReply | Error | null = null;
  let protocolError: string | null = null;
  /** Past the commit point: from here on a kill is never reported as a cancel. */
  let committed = false;
  /** The worker has exited (or been killed) and its timers cleared. */
  let finished = false;
  const stderrTail: string[] = [];
  const timers: Timer[] = [];
  /** Aborted to stop reading the worker's output, whether or not the worker is still there. */
  const drain = new AbortController();
  const kill = (why: string) => {
    // Recorded even when the worker has already exited: a second answer or a line too long can
    // still be read from its output after that, and a result with them is not to be trusted.
    protocolError ??= why;
    // And its output is no longer waited for: a process it left behind may hold the pipes
    // open for ever, and a deadline or a cancel is not a call to wait for them.
    drain.abort();
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    proc.kill("SIGKILL");
  };

  const onMessage = (message: WorkerMessage) => {
    switch (message.type) {
      case "step": host.step?.(message.text); break;
      case "log": host.log?.(message.text); break;
      case "commit":
        void (async () => {
          let ok = true;
          try {
            await host.commit?.();
          } catch {
            ok = false;
          }
          // Not armed once the worker is done with: the timer would only outlive it.
          if (ok && !finished) {
            committed = true;
            timers.push(setTimeout(() => kill(
              "The file worker did not finish after it began publishing and was killed; "
              + "what it made may be incomplete: check the destination folder",
            ), workerTimings.postCommitMs));
          }
          send({ type: "commit-reply", ok });
        })();
        break;
      case "result":
      case "error":
        if (outcome !== null) { kill("The file worker answered twice"); break; }
        outcome = message.type === "result"
          ? { path: message.path, recovery: message.recovery ?? null, content: message.content ?? null }
          : asError(message);
        // Nothing more is needed from it: the end of its input lets it exit.
        try { proc.stdin.end(); } catch { /* closed */ }
        break;
    }
  };

  const onCancel = () => {
    send({ type: "cancel" });
    timers.push(setTimeout(() => kill("Cancelled; the file worker did not stop in time and was killed"), workerTimings.cancelGraceMs));
  };
  if (host.signal?.aborted) onCancel();
  else host.signal?.addEventListener("abort", onCancel, { once: true });
  if (host.timeoutMs !== undefined) {
    timers.push(setTimeout(() => kill("The file worker took too long and was killed"), host.timeoutMs));
  }

  // Its output ends with it. Unless a process it started holds a pipe open: then the read
  // is given up a little after the worker is gone (the reaping above is still waited for).
  void proc.exited.then(() => {
    if (finished) return;
    timers.push(setTimeout(() => {
      if (!drain.signal.aborted) console.warn("[file-worker] a process the file worker started still holds its output open; no longer waiting for it");
      drain.abort();
    }, workerTimings.drainGraceMs));
  });

  try {
    await Promise.all([
      readLines(proc.stdout, line => {
        const message = parseWorkerMessage(line);
        if (message) onMessage(message);
        else if (line.trim() !== "") console.log(`[file-worker] ${line.slice(0, 500)}`);
      }, drain.signal).catch((err: unknown) => kill(err instanceof Error ? err.message : String(err))),
      readLines(proc.stderr, line => {
        if (line.trim() === "") return;
        stderrTail.push(line.slice(0, 500));
        if (stderrTail.length > 5) stderrTail.shift();
        console.error(`[file-worker] ${line.slice(0, 500)}`);
      }, drain.signal).catch(() => {}),
      proc.exited,
    ]);
  } finally {
    finished = true;
    for (const timer of timers) clearTimeout(timer);
    host.signal?.removeEventListener("abort", onCancel);
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
  }

  // A kill decided the outcome, even after a result: one that came with it is not trusted.
  if (protocolError !== null) {
    if (committed || !host.signal?.aborted) throw new JobError(protocolError);
    host.log?.(protocolError);
    throw new JobError("Cancelled");
  }
  const final = outcome as WorkerReply | Error | null;
  if (final instanceof Error) throw final;
  if (final === null) {
    const tail = stderrTail.length > 0 ? `: ${stderrTail.at(-1)}` : "";
    const after = committed ? " after it began publishing; what it made may be incomplete: check the destination folder" : "";
    throw new JobError(`The file worker stopped without an answer (exit code ${proc.exitCode ?? proc.signalCode})${after}${tail}`);
  }
  return final;
}
