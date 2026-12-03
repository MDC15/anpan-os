import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TerminalCommandStore } from "../stores/terminal-command-store";
import bashHook from "../shell/hook.bash" with { type: "text" };
import zshHook from "../shell/zshenv.zsh" with { type: "text" };
import type { Recording } from "./terminals";

/**
 * Recording the commands run in a browser terminal.
 *
 * The shell reports them. Reading what is typed would not do: a command recalled from the
 * history or completed with Tab is never typed in full, and a password typed at a prompt
 * would be recorded. So the terminal starts with an environment that makes zsh and bash load
 * a small hook (src/shell), which prints each command and how it ended as an escape sequence
 * that terminals ignore. No file of the user or the system is changed.
 *
 * It is a log of one's own work, not a security audit: it holds what the shell chose to
 * report. A command that starts with a space is left out, so are other shells, and so is what
 * runs inside `sudo -i`, `ssh` or a script — there the command that started it is the record.
 */

/** A report from the shell. */
export type HookReport =
  | { type: "start"; systemUser: string; cwd: string; command: string }
  | { type: "end"; exitCode: number };

const BEL = 0x07;
/** Longest report accepted: 4096 characters of command and the folder's path, in base64. */
const MAX_REPORT = 48 * 1024;

const decode = (base64: string) => Buffer.from(base64, "base64").toString("utf8");

/**
 * Finds the hook's reports in a terminal's output.
 *
 * Output is whatever programs print, including a file made to look like a report. Only the
 * hook knows `key`, which is new for each terminal.
 */
export class ReportReader {
  private readonly prefix: Buffer;
  /** The unfinished end of the output so far: part of a prefix, or a report without its end. */
  private rest: Buffer = Buffer.alloc(0);

  constructor(key: string, private readonly onReport: (report: HookReport) => void) {
    this.prefix = Buffer.from(`\x1b]7337;anpan;${key};`);
  }

  read(output: Uint8Array): void {
    let data = this.rest.length > 0 ? Buffer.concat([this.rest, output]) : Buffer.from(output.buffer, output.byteOffset, output.byteLength);
    for (;;) {
      let start = data.indexOf(this.prefix);
      if (start === -1) {
        this.rest = this.beginning(data);
        return;
      }
      const end = data.indexOf(BEL, start + this.prefix.length);
      if (end === -1) {
        // The newest, as below: an older one before it was cut short.
        const open = data.subarray(data.lastIndexOf(this.prefix));
        this.rest = open.length > MAX_REPORT ? this.beginning(data) : Buffer.from(open);
        return;
      }
      // A report cut short, such as by Ctrl+C, has the next one's beginning before its end.
      start = data.lastIndexOf(this.prefix, end);
      if (end - start <= MAX_REPORT) this.parse(data.toString("latin1", start + this.prefix.length, end));
      data = data.subarray(end + 1);
    }
  }

  /** The end of `data`, if it could be the beginning of a prefix; else nothing. */
  private beginning(data: Buffer): Buffer {
    const escape = data.lastIndexOf(0x1b);
    const tail = escape === -1 ? data.subarray(data.length) : data.subarray(escape);
    return this.prefix.subarray(0, tail.length).equals(tail) ? Buffer.from(tail) : Buffer.alloc(0);
  }

  private parse(report: string): void {
    const [type, ...fields] = report.split(";");
    if (type === "start" && fields.length === 3) {
      const [systemUser, cwd, command] = fields.map(decode) as [string, string, string];
      if (command) this.onReport({ type, systemUser, cwd, command });
    } else if (type === "end" && /^\d{1,3}$/.test(fields[0] ?? "")) {
      this.onReport({ type, exitCode: Number(fields[0]) });
    }
  }
}

/** Where the hooks are put for the shells to read. Only root can write there. */
export const HOOK_DIR = "/var/run/anpan-os/shell";

/** Write the hooks, unless they are there already. Any user's shell must be able to read them. */
export function installHooks(dir: string = HOOK_DIR): void {
  mkdirSync(dir, { recursive: true });
  // Whatever umask the service runs with.
  chmodSync(join(dir, ".."), 0o755);
  chmodSync(dir, 0o755);
  for (const [name, content] of [[".zshenv", zshHook], ["hook.bash", bashHook]] as const) {
    const path = join(dir, name);
    let current: string | null = null;
    try { current = readFileSync(path, "utf8"); } catch { /* not there yet */ }
    if (current === content) continue;
    // Moved into place whole: a shell starting meanwhile reads the old one or the new one.
    const temp = `${path}.${process.pid}`;
    writeFileSync(temp, content);
    chmodSync(temp, 0o644);
    renameSync(temp, path);
  }
}

/** The environment that makes zsh and bash load the hooks in `dir`. */
export function hookEnv(key: string, dir: string = HOOK_DIR): Record<string, string> {
  const bash = join(dir, "hook.bash");
  return {
    ANPAN_TERMINAL_KEY: key,
    ZDOTDIR: dir,
    // hook.bash looks for exactly this text, to take its place.
    PROMPT_COMMAND: `[ ! -r ${bash} ] || . ${bash}`,
  };
}

/** Record the commands of one terminal, or null when the hooks cannot be put in place. */
export function createRecording(terminalId: string, username: string, dir: string = HOOK_DIR): Recording | null {
  try {
    installHooks(dir);
  } catch (e) {
    // The terminal is worth more than its record.
    console.error("[terminal] commands will not be recorded:", e);
    return null;
  }

  // One write after another, so a command's end never comes before its start.
  let queue: Promise<void> = Promise.resolve();
  let running: number | null = null;
  const key = crypto.randomUUID();
  const reader = new ReportReader(key, report => {
    const at = new Date();
    queue = queue.then(async () => {
      if (report.type === "start") {
        const { systemUser, cwd, command } = report;
        running = null;
        running = await TerminalCommandStore.start({ terminalId, username, systemUser, cwd, command, startedAt: at });
      } else if (running !== null) {
        const id = running;
        running = null;
        await TerminalCommandStore.end(id, report.exitCode, at);
      }
    }).catch(e => console.error("[terminal] could not record a command:", e));
  });
  return { env: hookEnv(key, dir), read: output => reader.read(output) };
}
