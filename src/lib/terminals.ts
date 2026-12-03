import { config } from "../config";
import { SessionStore } from "../stores/session-store";
import { UserStore } from "../stores/user-store";
import { createRecording } from "./command-recorder";
import { FEATURES, IS_MACOS } from "./platform";
import {
  TERMINAL_CLOSE, TERMINAL_KEEP_MS, TERMINAL_MAX_COLS, TERMINAL_MAX_ROWS,
} from "./terminal-protocol";
import type { TerminalEvent } from "./terminal-protocol";

/**
 * Terminals in the browser.
 *
 * Each one is the system's own `login` program in a pseudo-terminal, so whoever opens it
 * signs in with a Linux (or macOS) username and password and gets that user's shell. The
 * server runs as root, and a shell started directly would be root's: a stolen browser
 * session would be a root prompt. `login` also sets up what a real login has — groups,
 * limits, the tty's owner, a session of its own outside the service's cgroup.
 *
 * The password goes through here as typed bytes and is neither kept nor logged. `login` does
 * not echo it, so it is not in the output kept for a reconnect either — unless it was typed
 * before the prompt for it, when any terminal shows it.
 */

/** A program running in a pseudo-terminal. */
export interface PtyProcess {
  write(data: Uint8Array): void;
  resize(cols: number, rows: number): void;
  /** Hang up, as closing a terminal window does, and make sure the program goes. */
  hangUp(): void;
  /** Settles once the program has ended and its last output was delivered. */
  ended: Promise<void>;
}

/**
 * Starts the login program, with `env` for the shell it leads to. Tests pass a fake, so they
 * never log anyone in.
 */
export type PtySpawner = (
  size: TerminalSize, onData: (data: Uint8Array) => void, env: Record<string, string>,
) => PtyProcess;

/** Takes down the commands run in one terminal. */
export interface Recording {
  /** What the shell needs to report them. */
  env: Record<string, string>;
  /** Everything the terminal prints, in which the reports are. */
  read(output: Uint8Array): void;
}

export interface TerminalSize { cols: number; rows: number }

/** The browser's end, as far as this needs it. */
export interface TerminalSocket {
  send(data: Uint8Array | string): void;
  /** Bytes accepted by `send` and not yet taken by the network. */
  buffered(): number;
  close(code: number, reason: string): void;
}

/** Whose terminal it is: the browser session, and the user it belongs to. */
export interface TerminalOwner { sid: string; userId: number; username: string }

/** Output kept per terminal, for a browser that comes back. */
const REPLAY_BYTES = 256 * 1024;
/** Unsent output after which a slow browser is skipped ahead instead of queued for. */
const BEHIND_BYTES = 1024 * 1024;
/** Terminals one user may have open, with and without a browser. */
export const MAX_TERMINALS = 8;
/** How often the browser session behind each terminal is checked again. */
const SESSION_CHECK_MS = 60_000;

/** Full terminal reset (RIS). */
const RESET = Buffer.from("\x1bc");

/** The last {@link REPLAY_BYTES} of a terminal's output. */
export class Replay {
  private chunks: Uint8Array[] = [];
  private size = 0;
  /** Bytes ever printed, kept or not. */
  total = 0;
  /** Whether older output was dropped, so the screen may not be fully reproduced. */
  truncated = false;

  constructor(private readonly limit: number = REPLAY_BYTES) {}

  push(chunk: Uint8Array): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    this.total += chunk.length;
    while (this.size > this.limit && this.chunks.length > 0) {
      const first = this.chunks[0]!;
      const excess = this.size - this.limit;
      this.truncated = true;
      if (first.length <= excess) {
        this.chunks.shift();
        this.size -= first.length;
      } else {
        this.chunks[0] = first.subarray(excess);
        this.size -= excess;
      }
    }
  }

  /**
   * The kept output in two parts: a reset and what was printed up to `seen` (a value `total`
   * had), and what came after. Output cut at its start begins at the next line, where there
   * is one nearby, so it does not open with half an escape sequence or character.
   */
  read(seen: number): { again: Uint8Array; fresh: Uint8Array } {
    const all = Buffer.concat(this.chunks);
    let from = 0;
    if (this.truncated) {
      from = all.subarray(0, 8192).indexOf(0x0a) + 1;
      // No line starts nearby: at least not in the middle of a UTF-8 character.
      while (from < 3 && (all[from]! & 0xc0) === 0x80) from++;
    }
    const split = Math.max(from, all.length - (this.total - seen));
    return { again: Buffer.concat([RESET, all.subarray(from, split)]), fresh: all.subarray(split) };
  }
}

interface Terminal {
  id: string;
  owner: TerminalOwner;
  pty: PtyProcess;
  size: TerminalSize;
  replay: Replay;
  socket: TerminalSocket | null;
  /** The browser could not keep up: nothing is sent until it has, then the replay is. */
  behind: boolean;
  /** How much of the output, as `replay.total` counts it, some browser was sent. */
  seen: number;
  /** Runs out when no browser came back. */
  keepTimer: Timer | null;
}

const clamp = (n: number, max: number) => Math.min(Math.max(Math.trunc(n) || 1, 1), max);
const validSize = ({ cols, rows }: TerminalSize): TerminalSize =>
  ({ cols: clamp(cols, TERMINAL_MAX_COLS), rows: clamp(rows, TERMINAL_MAX_ROWS) });

export interface TerminalManagerDeps {
  spawn: PtySpawner;
  /** Whether the browser session is still signed in. */
  isActive: (owner: TerminalOwner) => Promise<boolean>;
  /** Starts recording a terminal's commands, or null to leave them unrecorded. */
  record?: (terminalId: string, owner: TerminalOwner) => Recording | null;
  keepMs?: number;
  sessionCheckMs?: number;
}

/** The open terminals, and which browser each is connected to. */
export class TerminalManager {
  private readonly terminals = new Map<string, Terminal>();
  private readonly bySocket = new Map<TerminalSocket, Terminal>();
  private checkTimer: Timer | null = null;

  constructor(private readonly deps: TerminalManagerDeps) {}

  /** How many terminals are open, connected or kept. */
  get count(): number { return this.terminals.size; }

  /**
   * Connect a browser: to terminal `id` if that is still open and belongs to the same
   * browser session, otherwise to a new login.
   */
  async connect(owner: TerminalOwner, socket: TerminalSocket, requested: TerminalSize, id?: string): Promise<void> {
    const size = validSize(requested);
    const kept = id ? this.terminals.get(id) : undefined;
    // The session, not only the user: another browser of the same user would otherwise get
    // a logged-in shell without its password.
    if (kept && kept.owner.sid === owner.sid) this.resume(kept, socket, size);
    else if (!this.start(owner, socket, size)) return;

    // Asked after the terminal is registered, not before. A sign-out that came first is seen
    // here, and one that comes later finds the terminal through closeSession.
    const active = await this.deps.isActive(owner).catch(() => null);
    if (active === false) this.closeSession(owner.sid);
    // The question failed, which says nothing about the session: its terminals stay, and this
    // connection is dropped so that the browser asks again.
    if (active === null) {
      this.disconnect(socket);
      socket.close(1011, "Could not check the session.");
    }
  }

  private start(owner: TerminalOwner, socket: TerminalSocket, size: TerminalSize): boolean {
    const open = [...this.terminals.values()].filter(t => t.owner.userId === owner.userId);
    if (open.length >= MAX_TERMINALS) {
      socket.close(TERMINAL_CLOSE.limit, `${MAX_TERMINALS} terminals are already open. End one first.`);
      return false;
    }

    const id = crypto.randomUUID();
    const replay = new Replay();
    const recording = this.deps.record?.(id, owner) ?? null;
    let terminal: Terminal | null = null;
    let pty: PtyProcess;
    try {
      pty = this.deps.spawn(size, data => {
        recording?.read(data);
        replay.push(data);
        if (terminal) this.output(terminal, data);
      }, recording?.env ?? {});
    } catch (e) {
      console.error("[terminal] could not start login:", e);
      socket.close(TERMINAL_CLOSE.failed, "The login program could not be started.");
      return false;
    }
    terminal = { id, owner, pty, size, replay, socket, behind: false, seen: 0, keepTimer: null };
    this.terminals.set(id, terminal);
    this.bySocket.set(socket, terminal);
    this.watchSessions();
    void pty.ended.then(() => this.remove(id, TERMINAL_CLOSE.ended, "The session ended."));

    console.log(`[terminal] ${id.slice(0, 8)} opened by ${owner.username}`);
    this.tell(socket, { type: "ready", id, resumed: false });
    return true;
  }

  private resume(terminal: Terminal, socket: TerminalSocket, size: TerminalSize): void {
    const previous = terminal.socket;
    if (previous) {
      this.bySocket.delete(previous);
      previous.close(TERMINAL_CLOSE.takenOver, "This terminal was opened in another tab.");
    }
    if (terminal.keepTimer) clearTimeout(terminal.keepTimer);
    terminal.keepTimer = null;
    terminal.socket = socket;
    terminal.behind = false;
    this.bySocket.set(socket, terminal);
    this.tell(socket, { type: "ready", id: terminal.id, resumed: true });
    this.sendReplay(terminal);
    this.setSize(terminal, size);
  }

  /** Bytes typed in the browser. */
  input(socket: TerminalSocket, data: Uint8Array): void {
    this.bySocket.get(socket)?.pty.write(data);
  }

  /** The browser's terminal has a new size. */
  resize(socket: TerminalSocket, size: TerminalSize): void {
    const terminal = this.bySocket.get(socket);
    if (terminal) this.setSize(terminal, validSize(size));
  }

  /** The user ended the terminal. */
  end(socket: TerminalSocket): void {
    const terminal = this.bySocket.get(socket);
    if (terminal) this.remove(terminal.id, TERMINAL_CLOSE.ended, "The session ended.");
  }

  /** The browser's connection is gone: keep the terminal for a while, in case it returns. */
  disconnect(socket: TerminalSocket): void {
    const terminal = this.bySocket.get(socket);
    if (!terminal) return;
    this.bySocket.delete(socket);
    terminal.socket = null;
    terminal.behind = false;
    terminal.keepTimer = setTimeout(
      () => this.remove(terminal.id, TERMINAL_CLOSE.ended, "The session ended."),
      this.deps.keepMs ?? TERMINAL_KEEP_MS,
    );
    terminal.keepTimer.unref();
  }

  /** The browser has taken the output queued for it. */
  drained(socket: TerminalSocket): void {
    const terminal = this.bySocket.get(socket);
    if (terminal?.behind && socket.buffered() === 0) {
      terminal.behind = false;
      this.sendReplay(terminal);
    }
  }

  /** A browser signed out: end its terminals, and no other's. */
  closeSession(sid: string): void {
    this.closeWhere(t => t.owner.sid === sid);
  }

  /** The user's password changed, which ends every session of theirs. */
  closeUser(userId: number): void {
    this.closeWhere(t => t.owner.userId === userId);
  }

  private closeWhere(match: (t: Terminal) => boolean): void {
    for (const t of [...this.terminals.values()].filter(match)) {
      this.remove(t.id, TERMINAL_CLOSE.signedOut, "You were signed out of anpan-os.");
    }
  }

  private remove(id: string, code: number, reason: string): void {
    const terminal = this.terminals.get(id);
    if (!terminal) return;
    this.terminals.delete(id);
    if (terminal.keepTimer) clearTimeout(terminal.keepTimer);
    if (terminal.socket) {
      this.bySocket.delete(terminal.socket);
      terminal.socket.close(code, reason);
    }
    terminal.pty.hangUp();
    if (this.terminals.size === 0 && this.checkTimer) {
      clearInterval(this.checkTimer);
      this.checkTimer = null;
    }
    console.log(`[terminal] ${id.slice(0, 8)} closed`);
  }

  private output(terminal: Terminal, data: Uint8Array): void {
    if (!terminal.socket || terminal.behind) return;
    // A program that prints without end is faster than any network, and the terminal cannot
    // be told to wait. Past this point the browser gets the latest output, not all of it.
    if (terminal.socket.buffered() > BEHIND_BYTES) { terminal.behind = true; return; }
    terminal.socket.send(data);
    terminal.seen = terminal.replay.total;
  }

  private sendReplay(terminal: Terminal): void {
    if (!terminal.socket) return;
    // Apart, because a program may have asked the terminal something that no browser was sent
    // yet. It still waits for the answer, and the browser gives none to a replay.
    const { again, fresh } = terminal.replay.read(terminal.seen);
    this.tell(terminal.socket, { type: "replay" });
    terminal.socket.send(again);
    if (fresh.length > 0) terminal.socket.send(fresh);
    terminal.seen = terminal.replay.total;
    // With its start cut off, the output may not draw a full-screen program's whole screen.
    // Such programs draw it again when the size changes.
    if (terminal.replay.truncated) this.redraw(terminal);
  }

  private redraw(terminal: Terminal): void {
    const { cols, rows } = terminal.size;
    if (rows < 2) return;
    terminal.pty.resize(cols, rows - 1);
    setTimeout(() => {
      if (this.terminals.has(terminal.id)) terminal.pty.resize(terminal.size.cols, terminal.size.rows);
    }, 100).unref();
  }

  private setSize(terminal: Terminal, size: TerminalSize): void {
    if (terminal.size.cols === size.cols && terminal.size.rows === size.rows) return;
    terminal.size = size;
    terminal.pty.resize(size.cols, size.rows);
  }

  private tell(socket: TerminalSocket, event: TerminalEvent): void {
    socket.send(JSON.stringify(event));
  }

  /**
   * A connection outlives the check made when it opened, so ask again now and then. Signing
   * out and a password change end terminals at once; this catches a session that expired or
   * was removed some other way, such as `--reset-user` from a shell.
   */
  private watchSessions(): void {
    if (this.checkTimer) return;
    this.checkTimer = setInterval(async () => {
      const owners = new Map([...this.terminals.values()].map(t => [t.owner.sid, t.owner]));
      for (const [sid, owner] of owners) {
        // A failed lookup says nothing about the session; the next round asks again.
        const active = await this.deps.isActive(owner).catch(() => true);
        if (!active) this.closeSession(sid);
      }
    }, this.deps.sessionCheckMs ?? SESSION_CHECK_MS);
    this.checkTimer.unref();
  }
}

// ─── The real thing ──────────────────────────────────────────────────────────

/** Run `argv` in a pseudo-terminal. */
export function spawnPty(
  argv: string[], size: TerminalSize, onData: (data: Uint8Array) => void, env: Record<string, string> = {},
): PtyProcess {
  const eof = Promise.withResolvers<void>();
  const proc = Bun.spawn(argv, {
    cwd: "/",
    // Nothing of the server's own environment: the login program builds the user's.
    env: { TERM: "xterm-256color", PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", ...env },
    terminal: {
      ...size,
      name: "xterm-256color",
      // Copied: the buffer is not ours to keep.
      data: (_terminal, data) => onData(Uint8Array.from(data)),
      exit: () => eof.resolve(),
    },
  });
  const terminal = proc.terminal!;
  return {
    write: data => { if (!terminal.closed) terminal.write(data); },
    resize: (cols, rows) => { if (!terminal.closed) terminal.resize(cols, rows); },
    hangUp: () => {
      if (!terminal.closed) terminal.close();
      // Closing hangs up whatever runs in the terminal. `login` waits for its shell, and is
      // told separately in case it, or the shell, ignored that.
      const signal = (name: "SIGHUP" | "SIGKILL", after: number) =>
        setTimeout(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill(name); }, after).unref();
      signal("SIGHUP", 1000);
      signal("SIGKILL", 5000);
    },
    // The last output can arrive after the exit. A background job that keeps the terminal
    // open means its end never comes, so that is not waited for long.
    ended: proc.exited.then(() => Promise.race([eof.promise, Bun.sleep(250)])),
  };
}

/** Finds and starts the login program. An object, so the test preload can replace it. */
export const loginProgram = {
  path: (): string | null => Bun.which("login"),
  spawn: ((size, onData, env) => {
    const login = loginProgram.path();
    if (!login) throw new Error("login not found");
    // -p keeps the environment, which is how `env` reaches the shell. It is only what
    // spawnPty puts there. On Linux the system's own settings choose the language; macOS
    // leaves that to the terminal program, and without it a shell cannot edit "é".
    return spawnPty([login, "-p"], size, onData, { ...(IS_MACOS && { LANG: "en_US.UTF-8" }), ...env });
  }) as PtySpawner,
  isRoot: (): boolean => process.getuid?.() === 0,
};

/** Why terminals cannot be opened on this host, or null when they can. */
export function terminalUnavailable(): string | null {
  if (!FEATURES.terminal) return "The terminal is not supported on this system.";
  if (!config.terminalEnabled) return "The terminal is turned off: config.toml has enabled = false under [terminal].";
  if (!loginProgram.isRoot()) return "anpan-os is not running as root, so it cannot log anyone in.";
  if (!loginProgram.path()) return "The login program is not installed on this machine.";
  return null;
}

/** The server's terminals. */
export const terminals = new TerminalManager({
  spawn: (size, onData, env) => loginProgram.spawn(size, onData, env),
  record: (id, owner) => (config.recordCommands ? createRecording(id, owner.username) : null),
  isActive: async owner =>
    await SessionStore.isActive(owner.sid, owner.userId) && await UserStore.findById(owner.userId) !== null,
});
