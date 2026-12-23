/**
 * The worker's side: `anpan-os --file-worker`, started by the server for one operation.
 *
 * It reads its hello from stdin, makes sure it is exactly the user it was meant to be (on
 * macOS it first becomes that user), does the one operation with the same code the server
 * runs in-process for folders of root's, and reports on stdout. Nothing here decides what
 * may be touched: that is the kernel's job, since the worker has only its user's rights.
 */
import { compressToZip, extractArchive, type ArchiveReporter } from "../archives";
import { EnvFileError, readEnvFileBytes, recoverEnvFile, writeEnvFile } from "../env-files";
import { JobError } from "../jobs";
import { dropTo, identityProblem } from "./identity";
import {
  encodeLine, parseHello, parseParentMessage, readLines,
  type Identity, type WorkerMessage, type WorkerRequest,
} from "./protocol";

/** Write one message to stdout. */
function send(message: WorkerMessage): void {
  process.stdout.write(encodeLine(message));
}

/** Write the last message, wait until it is out, and exit. */
async function finish(message: WorkerMessage, code: number): Promise<never> {
  await new Promise<void>(resolve => process.stdout.write(encodeLine(message), () => resolve()));
  process.exit(code);
}

/**
 * Reports to the server, and learns from it of a cancel and of its answer at the commit
 * point. The end of stdin counts as a cancel: the server is gone, or has given up, and
 * nothing should be published that no one will be told about.
 */
class WorkerReporter implements ArchiveReporter {
  private cancelled = false;
  private pendingCommit: ((ok: boolean) => void) | null = null;

  step(text: string): void {
    send({ type: "step", text });
  }

  log(text: string): void {
    send({ type: "log", text });
  }

  throwIfCancelled(): void {
    if (this.cancelled) throw new JobError("Cancelled");
  }

  /** Ask the server to pass the job's commit point; throws when the job was cancelled. */
  async commit(): Promise<void> {
    this.throwIfCancelled();
    const ok = await new Promise<boolean>(resolve => {
      this.pendingCommit = resolve;
      send({ type: "commit" });
    });
    this.pendingCommit = null;
    if (!ok) {
      this.cancelled = true;
      throw new JobError("Cancelled");
    }
  }

  cancel(): void {
    this.cancelled = true;
  }

  answerCommit(ok: boolean): void {
    this.pendingCommit?.(ok);
  }

  endOfInput(): void {
    this.cancelled = true;
    this.pendingCommit?.(false);
  }
}

/** What an operation hands back besides its steps and log: the `result` message less its type. */
type Performed = Omit<Extract<WorkerMessage, { type: "result" }>, "type">;

/** Do `request`; what it produced. */
async function perform(request: WorkerRequest, reporter: WorkerReporter): Promise<Performed> {
  switch (request.op) {
    case "extract":
      return { path: await extractArchive(reporter, request.archive, request.destDir, request.limits, request.root) };
    case "compress":
      return { path: await compressToZip(reporter, request.sources, request.destDir, request.limits, request.root) };
    // The server may have gone (or given up) while the identity was checked; an env file
    // change it can no longer hear about is not started. One under way is not interrupted.
    case "write-env":
      reporter.throwIfCancelled();
      await writeEnvFile(request.dir, request.name, request.content);
      return { path: null };
    case "recover-env":
      reporter.throwIfCancelled();
      // What it found and did goes back: a restoration that found no sidecar is not one.
      return { path: null, recovery: await recoverEnvFile(request.dir, request.name, { discard: request.discard, force: request.force, next: request.next }) };
    case "read-env": {
      reporter.throwIfCancelled();
      const bytes = await readEnvFileBytes(request.dir, request.name, request.maxBytes);
      return { path: null, content: bytes === null ? undefined : bytes.toString("utf8") };
    }
  }
}

function errnoOf(err: unknown): string | undefined {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code) return code;
  const cause = (err as { cause?: unknown } | null)?.cause;
  return cause === undefined ? undefined : errnoOf(cause);
}

/**
 * An operation's failure as the message that carries it. A refusal for want of permission
 * says whose permission it was, since the person reading it may expect root's.
 */
function failure(err: unknown, who: Identity, archive: boolean): WorkerMessage {
  let message = err instanceof Error ? err.message : String(err);
  const code = errnoOf(err);
  if (code === "EACCES" || code === "EPERM") {
    message += ` (anpan-os works in this folder as ${who.name ?? `uid ${who.uid}`}, the folder's owner)`;
  }
  if (err instanceof EnvFileError) return { type: "error", kind: "env", message, status: err.status };
  if (err instanceof JobError || archive) return { type: "error", kind: "job", message };
  return { type: "error", kind: "other", message };
}

/** Run as the file worker: one operation, then exit. Never returns. */
export async function runFileWorker(): Promise<never> {
  const reporter = new WorkerReporter();
  let resolveHello: (line: string | null) => void = () => {};
  const helloLine = new Promise<string | null>(resolve => { resolveHello = resolve; });
  let first = true;
  void readLines(Bun.stdin.stream(), line => {
    if (first) {
      first = false;
      resolveHello(line);
      return;
    }
    const message = parseParentMessage(line);
    if (message?.type === "cancel") reporter.cancel();
    else if (message?.type === "commit-reply") reporter.answerCommit(message.ok);
  }).catch(() => {}).finally(() => {
    resolveHello(null);
    reporter.endOfInput();
  });

  const line = await helloLine;
  const hello = line === null ? null : parseHello(line);
  if (!hello) return finish({ type: "error", kind: "refused", message: "The file worker was not given a request it understands" }, 2);

  const refuse = (why: string) =>
    finish({ type: "error", kind: "refused", message: `The file worker did nothing: it is ${why}` }, 3);
  if (hello.drop) {
    // Only where a process's credentials are the whole process's; on Linux each thread has
    // its own, and the server sets the identity before the worker starts instead.
    if (process.platform === "linux") return refuse("asked to change its own identity on Linux");
    try {
      dropTo(hello.as);
    } catch (err) {
      return refuse(`unable to become uid ${hello.as.uid} (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  const problem = await identityProblem(hello.as);
  if (problem) return refuse(problem);

  const archive = hello.request.op === "extract" || hello.request.op === "compress";
  try {
    return finish({ type: "result", ...await perform(hello.request, reporter) }, 0);
  } catch (err) {
    return finish(failure(err, hello.as, archive), 1);
  }
}
