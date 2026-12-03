import { test, expect, describe, beforeEach, afterEach, jest } from "bun:test";
import { TerminalLink } from "../src/public/app/lib/terminal-link";
import type { TerminalCheck, TerminalStatus } from "../src/public/app/lib/terminal-link";
import { TERMINAL_CLOSE, TERMINAL_KEEP_MS } from "../src/lib/terminal-protocol";
import type { TerminalEvent, TerminalRequest } from "../src/lib/terminal-protocol";

/** The browser's side of a terminal: when it goes back to one, and what it says when it cannot. */

class FakeWebSocket {
  readyState: number = WebSocket.CONNECTING;
  binaryType = "blob";
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  requests: TerminalRequest[] = [];
  typed = "";
  closedByPage = false;
  constructor(readonly path: string) {}
  get query() { return new URLSearchParams(this.path.split("?")[1]); }
  send(data: string | Uint8Array) {
    if (typeof data === "string") this.requests.push(JSON.parse(data) as TerminalRequest);
    else this.typed += new TextDecoder().decode(data);
  }
  close() { this.closedByPage = true; this.readyState = WebSocket.CLOSED; }
  event(e: TerminalEvent) { this.onmessage?.({ data: JSON.stringify(e) }); }
  ready(id = "t1", resumed = false) { this.readyState = WebSocket.OPEN; this.event({ type: "ready", id, resumed }); }
  output(s: string) { this.onmessage?.({ data: new TextEncoder().encode(s).buffer }); }
  drop(code = 1006, reason = "") { this.readyState = WebSocket.CLOSED; this.onclose?.({ code, reason }); }
}

let sockets: FakeWebSocket[];
let statuses: TerminalStatus[];
let outputs: [string, boolean][];
let startedOver: number;
let remembered: string | null;
let check: TerminalCheck;
let link: TerminalLink;

const SIZE = { cols: 80, rows: 24 };
const last = () => sockets.at(-1)!;
const status = () => statuses.at(-1)!;
/** Let the fake clock run, and what was awaited meanwhile. */
const pass = async (ms: number) => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  jest.advanceTimersByTime(ms);
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

beforeEach(() => {
  jest.useFakeTimers();
  sockets = []; statuses = []; outputs = []; startedOver = 0; remembered = null; check = { answer: "yes" };
  link = new TerminalLink({
    connect: path => { const s = new FakeWebSocket(path); sockets.push(s); return s as unknown as WebSocket; },
    check: async () => check,
    remembered: { get: () => remembered, set: id => { remembered = id; } },
  }, {
    onStatus: s => statuses.push(s),
    onOutput: (data, replay) => outputs.push([new TextDecoder().decode(data), replay]),
    onStartedOver: () => { startedOver++; },
  });
});
afterEach(() => { link.stop(); jest.useRealTimers(); });

const start = async () => { link.start(SIZE); await pass(0); last().ready(); };

describe("TerminalLink", () => {
  test("opens a terminal, and remembers it for a reload", async () => {
    link.start(SIZE);
    expect(status()).toEqual({ phase: "connecting" });
    await pass(0);
    expect(Object.fromEntries(last().query)).toEqual({ cols: "80", rows: "24" });
    last().ready("t1");
    expect(status()).toEqual({ phase: "open" });
    expect(remembered).toBe("t1");

    last().output("hello");
    link.input("ls\r");
    link.resize({ cols: 90, rows: 30 });
    expect(outputs).toEqual([["hello", false]]);
    expect(last().typed).toBe("ls\r");
    expect(last().requests.at(-1)).toEqual({ type: "resize", cols: 90, rows: 30 });
  });

  test("a large paste arrives whole, in pieces", async () => {
    await start();
    const paste = "é".repeat(50_000);
    const frames: number[] = [];
    const parts: Uint8Array[] = [];
    last().send = data => { if (typeof data !== "string") { frames.push(data.length); parts.push(data); } };
    link.input(paste);
    expect(Math.max(...frames)).toBeLessThanOrEqual(32 * 1024);
    expect(new TextDecoder().decode(Buffer.concat(parts))).toBe(paste);
  });

  test("a lost connection goes back to the same terminal, whose replay is marked", async () => {
    await start();
    last().drop();
    expect(status()).toEqual({ phase: "reconnecting" });
    await pass(500);
    expect(sockets).toHaveLength(2);
    expect(last().query.get("id")).toBe("t1");
    last().ready("t1", true);
    last().event({ type: "replay" });
    last().output("again");
    last().output("new");
    expect(status()).toEqual({ phase: "open" });
    expect(outputs).toEqual([["again", true], ["new", false]]);
    expect(startedOver).toBe(0);
  });

  test("a terminal that is gone, as after a server restart, is said to be a new login", async () => {
    await start();
    last().drop();
    await pass(500);
    last().ready("t2", false);
    expect(startedOver).toBe(1);
    expect(remembered).toBe("t2");
  });

  test("a server out of reach is tried for as long as the terminal is kept, then no more", async () => {
    await start();
    check = { answer: "none" };
    last().drop();
    await pass(60_000);
    expect(status()).toEqual({ phase: "reconnecting" });
    for (let t = 0; t <= TERMINAL_KEEP_MS; t += 5000) await pass(5000);
    expect(status()).toMatchObject({ phase: "ended", next: "new" });
    expect(remembered).toBeNull();                      // a new session, not the old one
    const tries = statuses.length;
    await pass(60_000);
    expect(statuses).toHaveLength(tries);
  });

  test.each([
    ["ended",     "new",    null],
    ["signedOut", "new",    null],
    ["limit",     "new",    null],
    ["takenOver", "return", "t1"],
  ] as const)("when the server closes it (%s), it does not reconnect", async (why, next, kept) => {
    await start();
    last().drop(TERMINAL_CLOSE[why], "because");
    expect(status()).toEqual({ phase: "ended", reason: "because", next });
    expect(remembered).toBe(kept);
    await pass(60_000);
    expect(sockets).toHaveLength(1);
  });

  test("a refusal is shown in the server's words", async () => {
    check = { answer: "no", reason: "The terminal is turned off" };
    link.start(SIZE);
    await pass(0);
    expect(status()).toMatchObject({ phase: "ended", reason: "The terminal is turned off" });
    expect(sockets).toHaveLength(0);
  });

  test("a proxy that blocks WebSockets is named, not tried forever", async () => {
    link.start(SIZE);
    for (let i = 0; i < 3; i++) { await pass(5000); last().drop(); }
    expect(status()).toMatchObject({ phase: "ended", reason: expect.stringContaining("must allow WebSockets") });
    expect(sockets).toHaveLength(3);
  });

  test("a connection on which nothing is ever said is given up and tried again", async () => {
    link.start(SIZE);
    await pass(0);
    await pass(15_000);
    expect(sockets[0]!.closedByPage).toBe(true);
    expect(status()).toEqual({ phase: "reconnecting" });
    await pass(500);
    last().ready();
    await pass(20_000);
    expect(status()).toEqual({ phase: "open" });
  });

  test("a connection that died in silence is noticed, and one that answers is kept", async () => {
    await start();
    await pass(25_000);
    expect(last().requests.at(-1)).toEqual({ type: "ping" });
    last().event({ type: "pong" });
    await pass(10_000);
    expect(status()).toEqual({ phase: "open" });

    await pass(15_000);
    await pass(10_000);
    expect(status()).toEqual({ phase: "reconnecting" });
    expect(sockets[0]!.closedByPage).toBe(true);
  });

  test("starting again while the first start is still asking opens one connection", async () => {
    link.start(SIZE);
    link.start(SIZE);
    await pass(0);
    expect(sockets).toHaveLength(1);
  });

  test("leaving the page stops everything, also while it is still asking", async () => {
    link.start(SIZE);
    link.stop();
    await pass(60_000);
    expect(sockets).toHaveLength(0);

    await start();
    last().drop();
    link.stop();
    await pass(60_000);
    expect(sockets).toHaveLength(1);
  });
});
