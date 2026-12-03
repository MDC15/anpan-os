import { TERMINAL_CLOSE, TERMINAL_KEEP_MS } from "../../../lib/terminal-protocol";
import type { TerminalEvent, TerminalRequest } from "../../../lib/terminal-protocol";
import { api } from "./api";

/** Where the connection to a terminal stands. */
export type TerminalStatus =
  | { phase: "connecting" }
  | { phase: "open" }
  /** The connection dropped; the terminal is still there and is being gone back to. */
  | { phase: "reconnecting" }
  | {
      phase: "ended";
      reason: string;
      /** What a "start again" button does: go back to the same terminal, or log in anew. */
      next: "return" | "new";
    };

/** Whether the server would open a terminal now. */
export type TerminalCheck =
  | { answer: "yes" }
  | { answer: "no"; reason: string }
  /** No answer, or a proxy's answer rather than the server's. */
  | { answer: "none" };

export interface TerminalLinkDeps {
  connect: (path: string) => WebSocket;
  check: () => Promise<TerminalCheck>;
  /** The terminal this tab last had, kept across a reload. */
  remembered: { get(): string | null; set(id: string | null): void };
}

export interface TerminalLinkHandlers {
  onStatus: (status: TerminalStatus) => void;
  /** Output. A replay starts over: it resets the terminal, and answers to it must not be sent. */
  onOutput: (data: Uint8Array, replay: boolean) => void;
  /** A terminal this tab had is gone, and what follows is a new login. */
  onStartedOver: () => void;
}

/** First wait before connecting again; doubles up to {@link RETRY_MAX_MS}. */
const RETRY_MS = 500;
const RETRY_MAX_MS = 5000;
/** How often the link is tested, which also keeps a proxy from closing a quiet one. */
const PING_MS = 25_000;
/** How long the answer may take before the connection counts as lost. */
const PONG_MS = 10_000;
/** How long the server may take to say the terminal is ready, once connected to. */
const READY_MS = 15_000;
/** Connections refused in a row, by a server that says yes, before it is called a proxy's doing. */
const REFUSED_MAX = 3;
/** Input is sent in pieces, so a large paste is not one frame a proxy may refuse. */
const INPUT_CHUNK = 32 * 1024;

/**
 * The browser's side of one terminal: connects, goes back to the terminal after a lost
 * connection, and says what happened when it cannot.
 */
export class TerminalLink {
  private socket: WebSocket | null = null;
  private size = { cols: 80, rows: 24 };
  /** Which start this is. An attempt still asking the server belongs to the one it began in. */
  private run = 0;
  private replayNext = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private pongTimer: ReturnType<typeof setTimeout> | undefined;
  private readyTimer: ReturnType<typeof setTimeout> | undefined;
  private retries = 0;
  private refused = 0;
  /** When the connection was lost, or null while it is up. */
  private lostAt: number | null = null;
  private readonly encoder = new TextEncoder();

  constructor(private readonly deps: TerminalLinkDeps, private readonly handlers: TerminalLinkHandlers) {}

  /** Open the terminal: the one this tab had, if it is still there, else a new login. */
  start(size: { cols: number; rows: number }): void {
    this.stop();
    this.size = size;
    this.retries = 0;
    this.refused = 0;
    this.lostAt = null;
    this.handlers.onStatus({ phase: "connecting" });
    void this.attempt();
  }

  /** Leave the terminal. It is kept for a while on the server. */
  stop(): void {
    this.run++;
    this.dropSocket();
    clearTimeout(this.retryTimer);
  }

  /** End the terminal and whatever runs in it. */
  end(): void { this.request({ type: "end" }); }

  /** Send what was typed or pasted. */
  input(text: string): void {
    const bytes = this.encoder.encode(text);
    for (let i = 0; i < bytes.length; i += INPUT_CHUNK) this.sendBytes(bytes.subarray(i, i + INPUT_CHUNK));
  }

  /** Send bytes as they are: what xterm reports as binary, one character per byte. */
  inputBinary(binary: string): void {
    this.sendBytes(Uint8Array.from(binary, c => c.charCodeAt(0) & 0xff));
  }

  resize(size: { cols: number; rows: number }): void {
    this.size = size;
    this.request({ type: "resize", ...size });
  }

  private sendBytes(bytes: Uint8Array<ArrayBuffer>): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(bytes);
  }

  private request(message: TerminalRequest): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  /** Ask first: a browser is never told why a WebSocket was refused. */
  private async attempt(): Promise<void> {
    const run = this.run;
    const check = await this.deps.check();
    if (run !== this.run) return;
    if (check.answer === "no") return this.finish(check.reason, "return");
    if (check.answer === "none") return this.retry();

    const id = this.deps.remembered.get();
    const query = new URLSearchParams({ cols: String(this.size.cols), rows: String(this.size.rows) });
    if (id) query.set("id", id);

    const socket = this.deps.connect(`/api/terminal?${query}`);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    this.replayNext = false;
    let ready = false;
    // A proxy may accept the connection and pass nothing on.
    this.readyTimer = setTimeout(() => this.closed(1006, "", false), READY_MS);
    socket.onmessage = e => {
      clearTimeout(this.pongTimer);
      this.pongTimer = undefined;
      if (typeof e.data !== "string") {
        this.handlers.onOutput(new Uint8Array(e.data as ArrayBuffer), this.replayNext);
        this.replayNext = false;
        return;
      }
      const event = JSON.parse(e.data) as TerminalEvent;
      if (event.type === "replay") this.replayNext = true;
      if (event.type === "ready") {
        ready = true;
        clearTimeout(this.readyTimer);
        this.retries = 0;
        this.refused = 0;
        this.lostAt = null;
        this.deps.remembered.set(event.id);
        if (id && !event.resumed) this.handlers.onStartedOver();
        this.handlers.onStatus({ phase: "open" });
        this.keepAlive();
        // The window may have changed while this was connecting.
        this.request({ type: "resize", ...this.size });
      }
    };
    socket.onclose = e => {
      if (this.socket === socket) this.closed(e.code, e.reason, ready);
    };
  }

  private closed(code: number, reason: string, wasReady: boolean): void {
    this.dropSocket();
    switch (code) {
      case TERMINAL_CLOSE.ended:
      case TERMINAL_CLOSE.failed:
      case TERMINAL_CLOSE.signedOut:
      case TERMINAL_CLOSE.limit:
        return this.finish(reason, "new");
      case TERMINAL_CLOSE.takenOver:
        return this.finish(reason, "return");
    }
    // The server just said yes, and yet the WebSocket did not open. Once may be bad timing.
    if (!wasReady && ++this.refused >= REFUSED_MAX) {
      return this.finish(
        "The server answers, but the terminal's connection does not get through. A reverse proxy in front of anpan-os must allow WebSockets.",
        "return",
      );
    }
    this.retry();
  }

  private retry(): void {
    this.lostAt ??= Date.now();
    if (Date.now() - this.lostAt > TERMINAL_KEEP_MS) {
      return this.finish("The server has been out of reach for too long.", "new");
    }
    this.handlers.onStatus({ phase: "reconnecting" });
    const wait = Math.min(RETRY_MS * 2 ** this.retries++, RETRY_MAX_MS);
    this.retryTimer = setTimeout(() => void this.attempt(), wait);
  }

  private finish(reason: string, next: "return" | "new"): void {
    this.stop();
    // "New session" must not lead back to the old one, which the server may still have.
    if (next === "new") this.deps.remembered.set(null);
    this.handlers.onStatus({ phase: "ended", reason, next });
  }

  private keepAlive(): void {
    clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      this.request({ type: "ping" });
      // A connection that died without a word, such as after sleep, stays "open" for minutes.
      this.pongTimer ??= setTimeout(() => this.closed(1006, "", true), PONG_MS);
    }, PING_MS);
  }

  private dropSocket(): void {
    clearInterval(this.pingTimer);
    clearTimeout(this.readyTimer);
    clearTimeout(this.pongTimer);
    this.pongTimer = undefined;
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    socket.onmessage = null;
    socket.onclose = null;
    socket.close();
  }
}

/** Ask the server whether a terminal can be opened. */
export async function checkTerminal(): Promise<TerminalCheck> {
  try {
    const { error } = await api.api.terminal.check.post(undefined, { fetch: { signal: AbortSignal.timeout(10_000) } });
    if (!error) return { answer: "yes" };
    if (error.status === 401) return { answer: "no", reason: "You are signed out of anpan-os. Reload the page to sign in." };
    // The server's own refusals are JSON with a reason; a proxy's error page is neither.
    const value = error.value as { error?: unknown } | null;
    const reason = typeof value === "object" && value !== null ? value.error : undefined;
    return typeof reason === "string" && error.status < 500 ? { answer: "no", reason } : { answer: "none" };
  } catch {
    return { answer: "none" };
  }
}

const REMEMBER_KEY = "anpan.terminal";

/** The real thing. sessionStorage is per tab, so each tab goes back to its own terminal. */
export const browserTerminalDeps: TerminalLinkDeps = {
  connect: path => new WebSocket(`${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}${path}`),
  check: checkTerminal,
  remembered: {
    get: () => { try { return sessionStorage.getItem(REMEMBER_KEY); } catch { return null; } },
    set: id => {
      try {
        if (id) sessionStorage.setItem(REMEMBER_KEY, id);
        else sessionStorage.removeItem(REMEMBER_KEY);
      } catch { /* storage blocked: a reload then starts a new login */ }
    },
  },
};
