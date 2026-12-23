/**
 * What the server and a file worker say to each other: one JSON object per line.
 *
 * The server writes a {@link WorkerHello} as the first line of the worker's stdin, then
 * {@link ParentMessage}s. The worker answers on stdout with {@link WorkerMessage}s and ends
 * with exactly one `result` or `error`. Anything else on stdout (a module printing at
 * import, say) is not a message and is passed on to the server's log as it is.
 *
 * The worker runs as another user, who may be able to tamper with it (signal it, or on a
 * permissive system attach a debugger), so everything it says is treated as untrusted
 * input: each message is shape-checked and length-capped, and none of it decides anything
 * beyond the job's log, its commit and its reported outcome.
 */
import { isAbsolute } from "node:path";
import type { ArchiveLimits } from "../archives";
import type { Recovery } from "../env-files";

/** The user a worker runs as: its uid, primary gid and supplementary groups. */
export interface Identity {
  uid: number;
  gid: number;
  /** Supplementary groups; the primary gid may or may not be among them. */
  groups: number[];
  /** The account name, or null for a uid with no account on this system. */
  name: string | null;
}

/**
 * One operation a worker does. Paths are absolute, as the server resolved them: a worker starts
 * in `/`, so a relative one would name another place. An env file request whose folder is not
 * absolute is not one (see isRequest).
 */
export type WorkerRequest =
  | { op: "extract"; archive: string; destDir: string; limits: ArchiveLimits; root: string }
  | { op: "compress"; sources: string[]; destDir: string; limits: ArchiveLimits; root: string }
  /** Write an env file, keeping its sidecar (see writeEnvFile). */
  | { op: "write-env"; dir: string; name: string; content: string }
  /**
   * Read an env file, as the folder's owner: its content comes back in the result, at most
   * `maxBytes` of it (see readEnvFileBytes). A link, or a file the owner may not read, is refused.
   */
  | { op: "read-env"; dir: string; name: string; maxBytes: number }
  /**
   * Settle an env file's sidecar by the file's state; with `force` put the old content back
   * whatever the file holds, with `discard` only drop the sidecar (see recoverEnvFile). `next`,
   * the SHA-256 (hex) of what a failed write was writing, binds a forced recovery to that write.
   */
  | { op: "recover-env"; dir: string; name: string; discard: boolean; force: boolean; next?: string };

/** The first line the server sends. */
export interface WorkerHello {
  /** Who the worker must be running as before it does anything. */
  as: Identity;
  /**
   * Started as root, and to become `as` itself (macOS, where there is no setpriv). On Linux
   * the identity is set before the worker starts, and a worker that finds itself still root
   * refuses rather than dropping on its own.
   */
  drop: boolean;
  request: WorkerRequest;
}

/** Later lines from the server. */
export type ParentMessage =
  | { type: "cancel" }
  | { type: "commit-reply"; ok: boolean };

/**
 * How a failure reached the server, so it is raised as the same kind of error. `refused` is a
 * worker that did nothing at all (it was not given a request it understands, or is not who it
 * was meant to be): no operation ran, so no file was touched.
 */
export type WorkerErrorKind = "job" | "env" | "refused" | "other";

/** Lines from the worker. */
export type WorkerMessage =
  | { type: "step"; text: string }
  | { type: "log"; text: string }
  /** Asks to pass the job's commit point; answered with a `commit-reply`. */
  | { type: "commit" }
  /**
   * The path an archive operation produced (null for an env file operation); for `recover-env`
   * what it found and did, and for `read-env` the content read.
   */
  | { type: "result"; path: string | null; recovery?: Recovery; content?: string }
  | { type: "error"; kind: WorkerErrorKind; message: string; status?: 404 | 422 };

/**
 * The longest line either side accepts. A request carries at most the new content of an env
 * file; old content never crosses, as a sidecar stays in the folder (see recoverEnvFile).
 */
export const MAX_LINE_BYTES = 8 * 1024 * 1024;

/** The longest log or step text kept from a worker. */
const MAX_TEXT = 4000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isIdentity(value: unknown): value is Identity {
  return isRecord(value) && isId(value.uid) && isId(value.gid)
    && Array.isArray(value.groups) && value.groups.every(isId)
    && (value.name === null || typeof value.name === "string");
}

/**
 * A byte or entry limit: any finite number from zero up. Not an integer: a limit configured
 * in gigabytes (`extract_max_gb = 0.1`) is 107374182.4 bytes, and the archive code compares
 * against it as it is, in this process and in a worker alike. uid and gid stay integers.
 */
function isLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isLimits(value: unknown): value is ArchiveLimits {
  return isRecord(value) && isLimit(value.maxEntries) && isLimit(value.maxBytes) && isLimit(value.maxTarFileBytes);
}

const isString = (value: unknown): value is string => typeof value === "string";

/** An absolute path: the folder of an env file request (see WorkerRequest). */
const isAbsolutePath = (value: unknown): value is string => isString(value) && isAbsolute(value);

/** A SHA-256 digest as hex: what binds a forced recovery to its write. */
const isDigest = (value: unknown): value is string => isString(value) && /^[0-9a-f]{64}$/.test(value);

function isRequest(value: unknown): value is WorkerRequest {
  if (!isRecord(value)) return false;
  switch (value.op) {
    case "extract":
      return isString(value.archive) && isString(value.destDir) && isLimits(value.limits) && isString(value.root);
    case "compress":
      return Array.isArray(value.sources) && value.sources.every(isString)
        && isString(value.destDir) && isLimits(value.limits) && isString(value.root);
    case "write-env":
      return isAbsolutePath(value.dir) && isString(value.name) && isString(value.content);
    case "recover-env":
      return isAbsolutePath(value.dir) && isString(value.name) && typeof value.discard === "boolean" && typeof value.force === "boolean"
        && (value.next === undefined || isDigest(value.next));
    case "read-env":
      return isAbsolutePath(value.dir) && isString(value.name) && isId(value.maxBytes);
    default:
      return false;
  }
}

const RECOVERIES: readonly string[] = ["none", "restored", "removed", "finished", "changed", "discarded"];

/** A line as JSON, or undefined when it is not JSON at all. */
function parseJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/** The hello line, or null when it is not one. */
export function parseHello(line: string): WorkerHello | null {
  const value = parseJson(line);
  if (!isRecord(value) || !isIdentity(value.as) || typeof value.drop !== "boolean" || !isRequest(value.request)) return null;
  return { as: value.as, drop: value.drop, request: value.request };
}

/** A later line from the server, or null when it is not one. */
export function parseParentMessage(line: string): ParentMessage | null {
  const value = parseJson(line);
  if (!isRecord(value)) return null;
  if (value.type === "cancel") return { type: "cancel" };
  if (value.type === "commit-reply" && typeof value.ok === "boolean") return { type: "commit-reply", ok: value.ok };
  return null;
}

/**
 * A line from the worker as a message, or null when it is not one. Texts are cut to a
 * length a log line can take.
 */
export function parseWorkerMessage(line: string): WorkerMessage | null {
  const value = parseJson(line);
  if (!isRecord(value)) return null;
  switch (value.type) {
    case "step":
    case "log":
      return isString(value.text) ? { type: value.type, text: value.text.slice(0, MAX_TEXT) } : null;
    case "commit":
      return { type: "commit" };
    case "result": {
      if (value.path !== null && !isString(value.path)) return null;
      if (value.recovery !== undefined && !RECOVERIES.includes(value.recovery as string)) return null;
      if (value.content !== undefined && !isString(value.content)) return null;
      return { type: "result", path: value.path, recovery: value.recovery as Recovery | undefined, content: value.content };
    }
    case "error": {
      if (!isString(value.message) || !["job", "env", "refused", "other"].includes(value.kind as string)) return null;
      const status = value.status === 404 || value.status === 422 ? value.status : undefined;
      return { type: "error", kind: value.kind as WorkerErrorKind, message: value.message.slice(0, MAX_TEXT), status };
    }
    default:
      return null;
  }
}

/** One message as the line that carries it. */
export function encodeLine(message: WorkerHello | ParentMessage | WorkerMessage): string {
  return `${JSON.stringify(message)}\n`;
}

/**
 * Calls `onLine` for each line of `stream`, without its newline. A line longer than
 * {@link MAX_LINE_BYTES}, finished or not, ends the read with an error rather than being
 * buffered whole or delivered.
 *
 * Lines are found and measured in bytes, before decoding: a newline byte never occurs
 * inside a multibyte UTF-8 character, and a length in UTF-16 units would let a line of
 * three-byte characters run to three times the limit.
 *
 * When `signal` aborts, the stream is cancelled and the read ends at once, whether or not
 * the other end is still there: a pipe a stray process holds open would otherwise keep it
 * waiting for an end that does not come. What was read of a line not yet finished is dropped.
 */
export async function readLines(
  stream: ReadableStream<Uint8Array>, onLine: (line: string) => void, signal?: AbortSignal,
): Promise<void> {
  const decoder = new TextDecoder();
  const tooLong = () => new Error("A line was longer than the file worker protocol allows");
  /** The current line's bytes so far, and how many there are. */
  let parts: Uint8Array[] = [];
  let size = 0;
  const add = (piece: Uint8Array) => {
    if (size + piece.length > MAX_LINE_BYTES) throw tooLong();
    // Copied: the stream may reuse a chunk's memory for the next one.
    if (piece.length > 0) parts.push(piece.slice());
    size += piece.length;
  };
  const take = (): string => {
    const line = new Uint8Array(size);
    let at = 0;
    for (const part of parts) { line.set(part, at); at += part.length; }
    parts = [];
    size = 0;
    return decoder.decode(line);
  };
  const reader = stream.getReader();
  const stop = () => { reader.cancel().catch(() => {}); };
  if (signal?.aborted) stop();
  else signal?.addEventListener("abort", stop, { once: true });
  try {
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      let start = 0;
      for (let nl = chunk.indexOf(0x0a); nl >= 0; nl = chunk.indexOf(0x0a, start)) {
        add(chunk.subarray(start, nl));
        onLine(take());
        start = nl + 1;
      }
      add(chunk.subarray(start));
    }
  } catch (err) {
    // As a `for await` would on the way out: nothing more is wanted from the stream.
    stop();
    throw err;
  } finally {
    signal?.removeEventListener("abort", stop);
    reader.releaseLock();
  }
  if (size > 0 && !signal?.aborted) onLine(take());
}
