import { test, expect, describe, beforeAll, afterAll, afterEach, spyOn, type Mock } from "bun:test";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { db } from "../src/db/index";
import { users } from "../src/db/schema";
import { eq } from "drizzle-orm";
import { UserStore } from "../src/stores/user-store";
import { MAX_TERMINALS, Replay, TerminalManager, loginProgram, spawnPty, terminals } from "../src/lib/terminals";
import type { PtyProcess, PtySpawner, TerminalOwner, TerminalSize, TerminalSocket } from "../src/lib/terminals";
import { TERMINAL_CLOSE } from "../src/lib/terminal-protocol";
import type { TerminalEvent } from "../src/lib/terminal-protocol";
import { TEST_JWT, extractCookie } from "./helpers";

/**
 * The terminal in the browser. Nothing here starts the machine's login program: the manager
 * gets a fake one, and so does the route, which is driven over real WebSockets.
 */

const bytes = (s: string) => new TextEncoder().encode(s);
const text  = (b: Uint8Array) => new TextDecoder().decode(b);

class FakePty implements PtyProcess {
  written = "";
  sizes: TerminalSize[] = [];
  hungUp = false;
  private readonly end = Promise.withResolvers<void>();
  readonly ended = this.end.promise;
  constructor(readonly size: TerminalSize, readonly print: (data: Uint8Array) => void) {}
  write(data: Uint8Array) { this.written += text(data); }
  resize(cols: number, rows: number) { this.sizes.push({ cols, rows }); }
  hangUp() { this.hungUp = true; }
  async exit() { this.end.resolve(); await Bun.sleep(0); }
}

class FakeSocket implements TerminalSocket {
  events: TerminalEvent[] = [];
  output: string[] = [];
  closed: { code: number; reason: string } | null = null;
  queued = 0;
  send(data: Uint8Array | string) {
    if (typeof data === "string") this.events.push(JSON.parse(data) as TerminalEvent);
    else this.output.push(text(data));
  }
  buffered() { return this.queued; }
  close(code: number, reason: string) { this.closed = { code, reason }; }
  get id(): string {
    const ready = this.events.find(e => e.type === "ready");
    if (!ready) throw new Error("not connected");
    return ready.id;
  }
  get resumed() { return this.events.some(e => e.type === "ready" && e.resumed); }
}

const SIZE = { cols: 80, rows: 24 };
const owner = (sid = "s1", userId = 1): TerminalOwner => ({ sid, userId, username: "ana" });

function setUp(options: { active?: (o: TerminalOwner) => boolean; keepMs?: number; sessionCheckMs?: number } = {}) {
  const ptys: FakePty[] = [];
  const manager = new TerminalManager({
    spawn: (size, onData) => { const p = new FakePty(size, onData); ptys.push(p); return p; },
    isActive: async o => options.active?.(o) ?? true,
    keepMs: options.keepMs,
    sessionCheckMs: options.sessionCheckMs,
  });
  const connect = async (o = owner(), id?: string, size = SIZE) => {
    const socket = new FakeSocket();
    await manager.connect(o, socket, size, id);
    return socket;
  };
  return { manager, ptys, connect };
}

const quiet = spyOn(console, "log").mockImplementation(() => {});
afterAll(() => { quiet.mockRestore(); });

describe("a terminal", () => {
  test("carries bytes both ways, and the window's size", async () => {
    const { manager, ptys, connect } = setUp();
    const socket = await connect(owner(), undefined, { cols: 100, rows: 30 });
    expect(socket.events).toEqual([{ type: "ready", id: socket.id, resumed: false }]);
    expect(ptys[0]!.size).toEqual({ cols: 100, rows: 30 });

    ptys[0]!.print(bytes("ser8 login: "));
    manager.input(socket, bytes("ana\r"));
    manager.resize(socket, { cols: 120, rows: 40 });
    manager.resize(socket, { cols: 120, rows: 40 });
    expect(socket.output).toEqual(["ser8 login: "]);
    expect(ptys[0]!.written).toBe("ana\r");
    expect(ptys[0]!.sizes).toEqual([{ cols: 120, rows: 40 }]);
  });

  test("a size no window has is brought into range", async () => {
    const { ptys, connect } = setUp();
    await connect(owner(), undefined, { cols: 1e9, rows: Number.NaN });
    expect(ptys[0]!.size).toEqual({ cols: 1000, rows: 1 });
  });

  test("ends with its shell, and when the user ends it", async () => {
    const { manager, ptys, connect } = setUp();
    const exited = await connect();
    await ptys[0]!.exit();
    expect(exited.closed?.code).toBe(TERMINAL_CLOSE.ended);

    const ended = await connect();
    manager.end(ended);
    expect(ended.closed?.code).toBe(TERMINAL_CLOSE.ended);
    expect(ptys[1]!.hungUp).toBe(true);
    expect(manager.count).toBe(0);
  });

  test("one user can have only so many, and another user is not affected", async () => {
    const { manager, connect } = setUp();
    for (let i = 0; i < MAX_TERMINALS; i++) await connect(owner(`s${i}`));
    expect((await connect()).closed?.code).toBe(TERMINAL_CLOSE.limit);
    expect((await connect(owner("other", 2))).closed).toBeNull();
    expect(manager.count).toBe(MAX_TERMINALS + 1);
  });

  test("a login program that cannot start is reported, and leaves nothing behind", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    const manager = new TerminalManager({ spawn: () => { throw new Error("no pty"); }, isActive: async () => true });
    const socket = new FakeSocket();
    await manager.connect(owner(), socket, SIZE);
    expect(socket.closed?.code).toBe(TERMINAL_CLOSE.failed);
    expect(manager.count).toBe(0);
    error.mockRestore();
  });
});

describe("going back to a terminal", () => {
  test("shows what was printed, meanwhile too, after a reset", async () => {
    const { manager, ptys, connect } = setUp();
    const first = await connect();
    ptys[0]!.print(bytes("before "));
    manager.disconnect(first);
    ptys[0]!.print(bytes("meanwhile"));

    const second = await connect(owner(), first.id);
    expect(ptys).toHaveLength(1);
    expect(second.resumed).toBe(true);
    expect(second.events.map(e => e.type)).toEqual(["ready", "replay"]);
    // Apart: what the first browser was sent, and what is new and may hold open questions.
    expect(second.output).toEqual(["\x1bcbefore ", "meanwhile"]);
    expect(first.output).toEqual(["before "]);
  });

  test("the tab that had it is told, and can no longer type", async () => {
    const { manager, ptys, connect } = setUp();
    const first = await connect();
    const second = await connect(owner(), first.id);
    expect(first.closed?.code).toBe(TERMINAL_CLOSE.takenOver);
    manager.input(first, bytes("x"));
    // Its connection closing must not count as the new tab's.
    manager.disconnect(first);
    manager.input(second, bytes("y"));
    expect(ptys[0]!.written).toBe("y");
  });

  test("another browser of the same user gets a login, not the shell", async () => {
    const { ptys, connect } = setUp();
    const mine = await connect(owner("s1"));
    const other = await connect(owner("s2"), mine.id);
    expect(other.resumed).toBe(false);
    expect(other.id).not.toBe(mine.id);
    expect(mine.closed).toBeNull();
    expect(ptys).toHaveLength(2);
  });

  test("an unknown terminal is a new login", async () => {
    const { connect } = setUp();
    expect((await connect(owner(), "gone")).resumed).toBe(false);
  });

  test("a terminal nobody goes back to ends; one gone back to in time does not", async () => {
    const { manager, ptys, connect } = setUp({ keepMs: 30 });
    const left = await connect();
    const kept = await connect();
    manager.disconnect(left);
    manager.disconnect(kept);
    const back = await connect(owner(), kept.id);
    await Bun.sleep(60);
    expect(ptys.map(p => p.hungUp)).toEqual([true, false]);
    expect(back.closed).toBeNull();
  });
});

describe("signing out", () => {
  test("ends that browser's terminals, connected or kept, and no other's", async () => {
    const { manager, ptys, connect } = setUp();
    const here = await connect(owner("s1"));
    manager.disconnect(await connect(owner("s1")));
    const elsewhere = await connect(owner("s2"));
    manager.closeSession("s1");
    expect(here.closed?.code).toBe(TERMINAL_CLOSE.signedOut);
    expect(ptys.map(p => p.hungUp)).toEqual([true, true, false]);
    expect(elsewhere.closed).toBeNull();
  });

  test("just before the terminal opens is noticed", async () => {
    const { manager, ptys, connect } = setUp({ active: () => false });
    expect((await connect()).closed?.code).toBe(TERMINAL_CLOSE.signedOut);
    expect(ptys[0]!.hungUp).toBe(true);
    expect(manager.count).toBe(0);
  });

  test("a check that fails drops the connection, and leaves every terminal", async () => {
    let fail = false;
    const { manager, ptys, connect } = setUp({ active: () => { if (fail) throw new Error("database is locked"); return true; } });
    const first = await connect();
    fail = true;
    const second = await connect();
    expect(second.closed?.code).toBe(1011);
    expect(first.closed).toBeNull();
    expect(manager.count).toBe(2);
    fail = false;
    expect((await connect(owner(), second.id)).resumed).toBe(true);
    expect(ptys.some(p => p.hungUp)).toBe(false);
  });

  test("a session that ends some other way is noticed later", async () => {
    let active = true;
    const { connect } = setUp({ active: () => active, sessionCheckMs: 10 });
    const socket = await connect();
    await Bun.sleep(30);
    expect(socket.closed).toBeNull();
    active = false;
    await Bun.sleep(30);
    expect(socket.closed?.code).toBe(TERMINAL_CLOSE.signedOut);
  });
});

describe("a browser that cannot keep up", () => {
  test("is skipped ahead to the latest output, not queued for without end", async () => {
    const { manager, ptys, connect } = setUp();
    const socket = await connect();
    ptys[0]!.print(bytes("a"));
    socket.queued = 2 * 1024 * 1024;
    ptys[0]!.print(bytes("b"));
    ptys[0]!.print(bytes("c"));
    expect(socket.output).toEqual(["a"]);

    manager.drained(socket);                  // some taken, not all
    expect(socket.output).toEqual(["a"]);
    socket.queued = 0;
    manager.drained(socket);
    ptys[0]!.print(bytes("d"));
    expect(socket.events.at(-1)).toEqual({ type: "replay" });
    expect(socket.output).toEqual(["a", "\x1bca", "bc", "d"]);
  });
});

describe("Replay", () => {
  test("keeps the latest output, from the start of a line", () => {
    const replay = new Replay(10);
    replay.push(bytes("one\n"));
    expect(replay.truncated).toBe(false);
    replay.push(bytes("two\nthree\n"));
    expect(replay.truncated).toBe(true);
    expect(text(replay.read(replay.total).again)).toBe("\x1bcthree\n");
  });

  test("does not start in the middle of a character, and leaves short output alone", () => {
    const cut = new Replay(4);
    cut.push(bytes("aébc"));                             // 5 bytes: the cut is inside "é"
    cut.push(bytes("d"));
    expect(text(cut.read(cut.total).again)).toBe("\x1bcbcd");
    const whole = new Replay(10);
    whole.push(Uint8Array.of(0x9b, 0x41));
    expect(Buffer.from(whole.read(whole.total).again)).toEqual(Buffer.from([0x1b, 0x63, 0x9b, 0x41]));
  });

  test("a single chunk over the limit keeps its end", () => {
    const replay = new Replay(4);
    replay.push(bytes("abcdefgh"));
    expect(text(replay.read(replay.total).again)).toBe("\x1bcefgh");
  });

  test("tells apart what was seen, also when its beginning or all of it was dropped", () => {
    const read = (replay: Replay, seen: number) => {
      const { again, fresh } = replay.read(seen);
      return [text(again).slice(2), text(fresh)];
    };
    const replay = new Replay(6);
    replay.push(bytes("abcd"));
    replay.push(bytes("efgh"));
    expect(read(replay, 0)).toEqual(["", "cdefgh"]);
    expect(read(replay, 1)).toEqual(["", "cdefgh"]);
    expect(read(replay, 4)).toEqual(["cd", "efgh"]);
    expect(read(replay, 8)).toEqual(["cdefgh", ""]);
  });
});

describe("spawnPty", () => {
  test("runs a program in a real pseudo-terminal of the given size, with a clean environment", async () => {
    process.env.ANPAN_TEST_SECRET = "leaked";
    let out = "";
    const pty = spawnPty(["sh", "-c", 'stty size; echo "[$TERM][$ANPAN_TEST_SECRET]"; read line; echo "got $line"'],
      { cols: 101, rows: 31 }, d => { out += text(d); });
    pty.write(bytes("hello\r"));
    await pty.ended;
    delete process.env.ANPAN_TEST_SECRET;
    expect(out).toContain("31 101");
    expect(out).toContain("[xterm-256color][]");
    expect(out).toContain("got hello");
  });

  test("hanging up ends what runs in it", async () => {
    const pty = spawnPty(["sh", "-c", "sleep 60"], SIZE, () => {});
    await Bun.sleep(50);
    pty.hangUp();
    await pty.ended;
  });
});

describe("/api/terminal", () => {
  const app = createApp(TEST_JWT);
  const username = `terminal-${crypto.randomUUID().slice(0, 8)}`;
  const password = "first-password-1";
  let base: string;
  let ptys: FakePty[] = [];
  let mocks: Mock<(...args: never[]) => unknown>[] = [];

  beforeAll(async () => {
    await UserStore.create(username, password);
    app.listen({ port: 0, hostname: "127.0.0.1" });
    base = `127.0.0.1:${app.server!.port}`;
    const fake: PtySpawner = (size, onData) => { const p = new FakePty(size, onData); ptys.push(p); return p; };
    mocks = [
      spyOn(loginProgram, "spawn").mockImplementation(fake),
      spyOn(loginProgram, "isRoot").mockReturnValue(true),
      spyOn(loginProgram, "path").mockReturnValue("/usr/bin/login"),
    ] as unknown as typeof mocks;
  });
  afterEach(() => { ptys = []; });
  afterAll(async () => {
    for (const m of mocks) m.mockRestore();
    await app.stop(true);
    await db.delete(users).where(eq(users.username, username));
  });

  const post = (path: string, headers: Record<string, string>, body?: object, method = "POST") =>
    fetch(`http://${base}${path}`, {
      method,
      headers: { ...headers, ...(body && { "content-type": "application/json" }) },
      body: body && JSON.stringify(body),
    });

  const signIn = async (pw = password) =>
    extractCookie(await post("/api/auth/login", {}, { username, password: pw })).cookie;

  /** Open a WebSocket the way a browser does, or with whatever headers a test sends. */
  async function open(headers: Record<string, string>, query = "cols=80&rows=24") {
    const options = { headers: { origin: `http://${base}`, ...headers } };
    const ws = new WebSocket(`ws://${base}/api/terminal?${query}`, options as unknown as string[]);
    ws.binaryType = "arraybuffer";
    const events: TerminalEvent[] = [];
    let output = "";
    const closed = new Promise<{ code: number; reason: string }>(r => { ws.onclose = e => r({ code: e.code, reason: e.reason }); });
    ws.onmessage = e => {
      if (typeof e.data === "string") events.push(JSON.parse(e.data) as TerminalEvent);
      else output += text(new Uint8Array(e.data as ArrayBuffer));
    };
    const opened = await Promise.race([new Promise<boolean>(r => { ws.onopen = () => r(true); }), closed.then(() => false)]);
    await Bun.sleep(20);
    return { ws, events, closed, opened, output: () => output };
  }

  test("a signed-in browser gets a terminal", async () => {
    const t = await open({ cookie: await signIn() }, "cols=90&rows=20");
    expect(t.opened).toBe(true);
    expect(t.events).toMatchObject([{ type: "ready", resumed: false }]);
    expect(ptys[0]!.size).toEqual({ cols: 90, rows: 20 });

    ptys[0]!.print(Uint8Array.of(0xe2, 0x94, 0x80));
    t.ws.send(bytes('{"type":"end"}'));                                  // typed, so not a command
    t.ws.send(JSON.stringify({ type: "resize", cols: 100, rows: 25 }));
    t.ws.send(JSON.stringify({ type: "ping" }));
    t.ws.send("nonsense");
    await Bun.sleep(30);
    expect(t.output()).toBe("─");
    expect(ptys[0]!.written).toBe('{"type":"end"}');
    expect(ptys[0]!.sizes).toEqual([{ cols: 100, rows: 25 }]);
    expect(t.events.at(-1)).toEqual({ type: "pong" });

    t.ws.send(JSON.stringify({ type: "end" }));
    expect((await t.closed).code).toBe(TERMINAL_CLOSE.ended);
  });

  test("nobody else does: no session, an API key, or another site's page", async () => {
    const cookie = await signIn();
    const refused = [
      await open({}),
      await open({ cookie, authorization: "Bearer anpan_0123456789ab_x" }),
      await open({ cookie, origin: "https://evil.example" }),
      await open({ cookie, origin: "null" }),
      await open({ cookie, origin: "" }),
    ];
    expect(refused.map(t => t.opened)).toEqual([false, false, false, false, false]);
    expect(ptys).toHaveLength(0);
  });

  test("signing out ends it, and the cookie opens no other", async () => {
    const cookie = await signIn();
    const t = await open({ cookie });
    const other = await open({ cookie: await signIn() });
    await post("/api/auth/logout", { cookie });
    expect((await t.closed).code).toBe(TERMINAL_CLOSE.signedOut);
    expect(ptys.map(p => p.hungUp)).toEqual([true, false]);
    expect((await open({ cookie })).opened).toBe(false);
    other.ws.send(JSON.stringify({ type: "end" }));
    await other.closed;
  });

  test("a password change ends every terminal of the user", async () => {
    const cookie = await signIn();
    const [a, b] = [await open({ cookie }), await open({ cookie: await signIn() })];
    const changed = await post("/api/auth/password", { cookie }, { currentPassword: password, newPassword: "second-password-2" }, "PUT");
    expect(changed.status).toBe(200);
    expect((await a.closed).code).toBe(TERMINAL_CLOSE.signedOut);
    expect((await b.closed).code).toBe(TERMINAL_CLOSE.signedOut);
    await post("/api/auth/password", { cookie: extractCookie(changed).cookie }, { currentPassword: "second-password-2", newPassword: password }, "PUT");
    expect(terminals.count).toBe(0);
  });

  test("check says why not", async () => {
    const cookie = await signIn();
    const check = async (headers: Record<string, string> = { cookie }) => {
      const res = await post("/api/terminal/check", headers);
      return { status: res.status, error: ((await res.json()) as { error?: string }).error };
    };
    expect(await check()).toEqual({ status: 200, error: undefined });
    expect((await check({})).status).toBe(401);
    expect((await check({ cookie, origin: "https://evil.example" })).status).toBe(403);

    // An own property over the class's getter: spyOn cannot replace one.
    Object.defineProperty(config, "terminalEnabled", { value: false, configurable: true });
    expect(await check()).toMatchObject({ status: 409, error: expect.stringContaining("turned off") });
    expect((await open({ cookie })).opened).toBe(false);
    Reflect.deleteProperty(config, "terminalEnabled");
    expect(config.terminalEnabled).toBe(true);

    const user = spyOn(loginProgram, "isRoot").mockReturnValue(false);
    expect(await check()).toMatchObject({ status: 409, error: expect.stringContaining("not running as root") });
    user.mockReturnValue(true);
  });
});
