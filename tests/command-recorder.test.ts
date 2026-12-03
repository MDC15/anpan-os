import { test, expect, describe, beforeAll, beforeEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReportReader, createRecording, hookEnv, installHooks } from "../src/lib/command-recorder";
import type { HookReport } from "../src/lib/command-recorder";
import { spawnPty } from "../src/lib/terminals";
import { db } from "../src/db/index";
import { terminalCommands } from "../src/db/schema";
import { COMMANDS_PAGE, KEPT_COMMANDS, TerminalCommandStore } from "../src/stores/terminal-command-store";
import { createApp } from "../src/app";
import { TEST_JWT, loginAs } from "./helpers";

/**
 * Recording what is run in a browser terminal: the shells' hooks, run in real shells, the
 * reader that finds their reports in the output, and the record itself.
 */

const b64 = (s: string) => Buffer.from(s).toString("base64");
const startReport = (key: string, command: string) => `\x1b]7337;anpan;${key};start;${b64("ana")};${b64("/srv")};${b64(command)}\x07`;

function reader(key = "k1") {
  const reports: HookReport[] = [];
  const r = new ReportReader(key, report => reports.push(report));
  return { reports, read: (s: string) => r.read(Buffer.from(s)) };
}

describe("ReportReader", () => {
  test("finds reports among output", () => {
    const { reports, read } = reader();
    read(`$ ls\r\n${startReport("k1", "ls; echo 'ü'")}a b\r\n\x1b]7337;anpan;k1;end;2\x07$ `);
    expect(reports).toEqual([
      { type: "start", systemUser: "ana", cwd: "/srv", command: "ls; echo 'ü'" },
      { type: "end", exitCode: 2 },
    ]);
  });

  test("a report may be cut anywhere", () => {
    const { reports, read } = reader();
    for (const char of `x\x1b[0m\x1b${startReport("k1", "make")}y\x1b]7337;anpan;k1;end;0\x07`) read(char);
    expect(reports.map(r => r.type)).toEqual(["start", "end"]);
  });

  test("output that imitates a report without the terminal's key is only output", () => {
    const { reports, read } = reader();
    read(startReport("guess", "rm -rf /"));
    read("\x1b]7337;anpan;k1;end;none\x07\x1b]7337;anpan;k1;start;x\x07");
    expect(reports).toEqual([]);
  });

  test("a report cut short does not take the next one with it", () => {
    const { reports, read } = reader();
    read("\x1b]7337;anpan;k1;start;YW5h;^C\r\n$ \x1b]7337;anpan;k1;end;130\x07");
    expect(reports).toEqual([{ type: "end", exitCode: 130 }]);
  });

  test("a report that is too long is left out, in one read or in many", () => {
    const { reports, read } = reader();
    const long = startReport("k1", "x".repeat(60_000));
    read(long);
    for (let i = 0; i < long.length; i += 1000) read(long.slice(i, i + 1000));
    read(startReport("k1", "ls"));
    expect(reports).toMatchObject([{ command: "ls" }]);
  });

  test("a report right behind one that is given up is found, wherever it is cut", () => {
    const unfinished = `\x1b]7337;anpan;k1;start;${"A".repeat(60_000)}`;
    const next = startReport("k1", "ls");
    for (const cut of [1, 5, 20, next.length - 1]) {
      const { reports, read } = reader();
      read(unfinished + next.slice(0, cut));
      read(next.slice(cut));
      expect(reports).toMatchObject([{ command: "ls" }]);
    }
  });

  test("a report that never ends is given up, and later ones are found", () => {
    const { reports, read } = reader();
    read("\x1b]7337;anpan;k1;start;");
    for (let i = 0; i < 8; i++) read("A".repeat(10_000));
    read(startReport("k1", "ls"));
    expect(reports).toHaveLength(1);
  });
});

// ─── In real shells ──────────────────────────────────────────────────────────

const dir = mkdtempSync(join(tmpdir(), "anpan-hook-"));
const home = join(dir, "home");
const hooks = join(dir, "anpan-os", "shell");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Type `lines` into a shell started the way a terminal starts one; return output and reports. */
async function inShell(argv: string[], lines: string[], env: Record<string, string> = {}) {
  const reports: HookReport[] = [];
  let output = "";
  const key = crypto.randomUUID();
  const report = new ReportReader(key, r => reports.push(r));
  const pty = spawnPty(argv, { cols: 200, rows: 50 }, data => { output += Buffer.from(data).toString(); report.read(data); },
    { HOME: home, LANG: "C.UTF-8", ...hookEnv(key, hooks), ...env });
  const prompted = async (count: number) => {
    for (let i = 0; i < 100 && output.split("READY> ").length - 1 < count; i++) await Bun.sleep(50);
  };
  // Each line once the prompt is back, as a person would: the shell redraws what it gets early.
  for (const [i, line] of lines.entries()) {
    await prompted(i + 1);
    pty.write(Buffer.from(`${line}\r`));
  }
  await prompted(lines.length + 1);
  pty.write(Buffer.from("\x04"));
  await Promise.race([pty.ended, Bun.sleep(3000)]);
  pty.hangUp();
  return { output, reports, commands: reports.filter(r => r.type === "start").map(r => r.command) };
}

const bash = Bun.which("bash");
// PS0, which the hook needs, came with bash 4.4; macOS has 3.2.
const bashVersion = bash ? Bun.spawnSync([bash, "-c", "echo $((BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1]))"]).stdout.toString() : "0";
const zsh = Bun.which("zsh");

beforeAll(async () => {
  installHooks(hooks);
  await Bun.write(join(home, ".bash_profile"), "PS1='READY> '\nHISTCONTROL=ignoreboth\nPROMPT_COMMAND=\"$PROMPT_COMMAND; mine=\\$((mine + 1))\"\nset -o histexpand\n");
  await Bun.write(join(home, ".zshenv"), "export FROM_ZSHENV=1\nalias printf=false\n");
  await Bun.write(join(home, ".zshrc"), "PS1='READY> '\nunsetopt zle prompt_cr\nsetopt hist_ignore_space\nprecmd_functions+=(mine)\nmine() { mine=$((mine + 1)) }\n");
});

describe.each([
  ["bash", bash, Number(bashVersion) >= 404, ["-l"]],
  ["zsh",  zsh,  zsh !== null,               ["-l"]],
] as const)("the %s hook", (name, path, usable, args) => {
  const run = (lines: string[], env?: Record<string, string>) => inShell([path!, ...args], lines, env);

  test.skipIf(!usable)("reports each command, where it ran and how it ended", async () => {
    const { reports } = await run(["cd /", "false", "echo 'a;b ü' | cat"]);
    const me = Bun.spawnSync(["id", "-un"]).stdout.toString().trim();
    expect(reports).toEqual([
      { type: "start", systemUser: me, cwd: "/",  command: "cd /" },
      { type: "end", exitCode: 0 },
      { type: "start", systemUser: me, cwd: "/", command: "false" },
      { type: "end", exitCode: 1 },
      { type: "start", systemUser: me, cwd: "/", command: "echo 'a;b ü' | cat" },
      { type: "end", exitCode: 0 },
    ]);
  });

  test.skipIf(!usable)("leaves out a command that starts with a space, and an empty line", async () => {
    const { commands, output } = await run([" echo hid''den", "", "echo shown"]);
    expect(output).toContain("hidden");
    expect(commands).toEqual(["echo shown"]);
  });

  test.skipIf(!usable)("keeps the user's own setup, and the exit status", async () => {
    const { output, commands } = await run(["true", "(exit 7)", "echo \"status=$? mine=$mine\"", "echo \"dir=[$ZDOTDIR] key=[$ANPAN_TERMINAL_KEY]\"", "echo left=$(env | grep -cE '^(ANPAN|ZDOTDIR|PROMPT_COMMAND)')"]);
    expect(output).toMatch(/status=7 mine=[3-9]/);
    expect(output).toContain("dir=[] key=[]");
    expect(output).toContain("left=0\r");
    expect(commands).toHaveLength(5);
  });

  test.skipIf(!usable)("a shell started inside it is left alone", async () => {
    const { output, commands } = await run([`${name} -c 'echo in''ner'`]);
    expect(output).toContain("inner");
    expect(output).not.toMatch(/No such file|command not found|parse error/);
    expect(commands).toHaveLength(1);
  });
});

test.skipIf(!zsh)("zsh leaves out a command that starts with a space, also where its history drops the space", async () => {
  const tidy = join(dir, "tidy");
  await Bun.write(join(tidy, ".zshrc"), "PS1='READY> '\nunsetopt zle prompt_cr\nHISTSIZE=100\nsetopt hist_reduce_blanks\n");
  const { commands, output } = await inShell([zsh!, "-l"], ["  echo hid''den", "echo   shown"], { HOME: tidy });
  expect(output).toContain("hidden");
  expect(commands).toEqual(["echo shown"]);
});

test.skipIf(Number(bashVersion) < 404)("a bash command that clears the history still ends", async () => {
  const { reports } = await inShell([bash!, "-l"], ["history -c"]);
  expect(reports.map(r => r.type)).toEqual(["start", "end"]);
});

test.skipIf(!zsh)("zsh still reads the user's .zshenv", async () => {
  const { output } = await inShell([zsh!, "-l"], ["echo env=$FROM_ZSHENV"]);
  expect(output).toContain("env=1");
});

test.each([
  ["in the same text", 404, 'PROMPT_COMMAND="mine=1; $PROMPT_COMMAND; other=1"'],
  // Arrays run in full since bash 5.1.
  ["as an array",      501, 'PROMPT_COMMAND=("mine=1" "${PROMPT_COMMAND[@]}" "other=1")'],
  ["and twice",        501, 'PROMPT_COMMAND=("$PROMPT_COMMAND" "mine=1" "$PROMPT_COMMAND" "other=1")'],
] as const)("bash reports the right results with something in front of the hook, %s", async (_, since, setUp) => {
  if (Number(bashVersion) < since) return;
  const first = join(dir, `first-${crypto.randomUUID()}`);
  await Bun.write(join(first, ".bash_profile"), `PS1='READY> '\n${setUp}\n`);
  const { reports, output } = await inShell([bash!, "-l"], ["false", "echo is=$mine$other", "(exit 3)"], { HOME: first });
  expect(output).toContain("is=11");
  expect(reports.map(r => (r.type === "end" ? r.exitCode : r.command))).toEqual(["false", 1, "echo is=$mine$other", 0, "(exit 3)", 3]);
});

test.skipIf(!bash)("bash without the hook's file starts as usual", async () => {
  const gone = hookEnv("k", join(dir, "gone"));
  const { output } = await inShell([bash!, "-l"], ["echo fi''ne"], gone);
  expect(output).toContain("fine");
  expect(output).not.toContain("No such file");
});

test("the hooks can be read by every user, and are put back when changed", () => {
  for (const file of [".zshenv", "hook.bash"]) expect(statSync(join(hooks, file)).mode & 0o777).toBe(0o644);
  expect(statSync(hooks).mode & 0o777).toBe(0o755);
  writeFileSync(join(hooks, "hook.bash"), "old");
  installHooks(hooks);
  expect(statSync(join(hooks, "hook.bash")).size).toBeGreaterThan(500);
});

// ─── The record ──────────────────────────────────────────────────────────────

describe("the record", () => {
  const app = createApp(TEST_JWT);
  let cookie: string;
  beforeAll(async () => { cookie = await loginAs(); });
  beforeEach(async () => { await TerminalCommandStore.clear(); });
  afterAll(async () => { await TerminalCommandStore.clear(); });

  const request = (method: string, path: string, headers: Record<string, string> = { cookie }) =>
    app.handle(new Request(`http://localhost/api/terminal${path}`, { method, headers }));
  type Listing = { recording: boolean; more: boolean; commands: { id: number; command: string; exitCode: number | null; systemUser: string }[] };
  const list = async (query = "") => (await (await request("GET", `/commands${query}`)).json()) as Listing;

  const add = (command: string, cwd = "/srv") => TerminalCommandStore.start({
    terminalId: "t", username: "admin", systemUser: "ana", cwd, command, startedAt: new Date(),
  });

  test("holds what a terminal's shell reports", async () => {
    const recording = createRecording("t1", "admin", hooks)!;
    const key = recording.env.ANPAN_TERMINAL_KEY!;
    recording.read(Buffer.from(`${startReport(key, "make")}\x1b]7337;anpan;${key};end;2\x07\x1b]7337;anpan;${key};end;0\x07${startReport(key, "top")}`));
    await Bun.sleep(50);
    expect((await list()).commands).toMatchObject([
      { command: "top",  exitCode: null, systemUser: "ana" },
      { command: "make", exitCode: 2,    systemUser: "ana" },
    ]);
  });

  test("a terminal still opens when the hooks cannot be written", () => {
    const error = console.error;
    console.error = () => {};
    try { expect(createRecording("t1", "admin", "/proc/nope/shell")).toBeNull(); } finally { console.error = error; }
  });

  test("keeps only the latest, whatever their number is", async () => {
    const first = await add("old");
    await db.insert(terminalCommands).values({ id: first + KEPT_COMMANDS - 1, terminalId: "t", username: "admin", systemUser: "ana", cwd: "/", command: "near", startedAt: new Date() });
    expect((await list()).commands.map(c => c.command)).toEqual(["near", "old"]);
    await add("new");
    expect((await list()).commands.map(c => c.command)).toEqual(["new", "near"]);
  });

  test("can be searched, with % and _ as themselves", async () => {
    for (const c of ["docker ps", "echo 100%", "echo 100x", "a_b", "axb"]) await add(c);
    await add("ls", "/opt/docker");
    const found = async (s: string) => (await list(`?search=${encodeURIComponent(s)}`)).commands.map(c => c.command);
    expect(await found("docker")).toEqual(["ls", "docker ps"]);
    expect(await found("100%")).toEqual(["echo 100%"]);
    expect(await found("a_b")).toEqual(["a_b"]);
  });

  test("comes in pages, newest first, and can be cleared", async () => {
    for (let i = 0; i < COMMANDS_PAGE + 3; i++) await add(`c${i}`);
    const first = await list();
    expect(first).toMatchObject({ more: true, recording: true });
    expect(first.commands).toHaveLength(COMMANDS_PAGE);
    const second = await list(`?before=${first.commands.at(-1)!.id}`);
    expect(second.more).toBe(false);
    expect(second.commands.map(c => c.command)).toEqual(["c2", "c1", "c0"]);

    expect((await request("DELETE", "/commands")).status).toBe(200);
    expect((await list()).commands).toEqual([]);
  });

  test("is for a signed-in browser only, also where no terminal can be opened", async () => {
    expect((await request("GET", "/commands", {})).status).toBe(401);
    expect((await request("GET", "/commands", { cookie, authorization: "Bearer anpan_0123456789ab_x" })).status).toBe(403);
    expect((await request("DELETE", "/commands", { cookie, origin: "https://evil.example" })).status).toBe(403);
    expect((await request("GET", "/commands")).status).toBe(200);
    if (process.getuid?.() !== 0) expect((await request("POST", "/check")).status).toBe(409);
  });
});
