/**
 * The MCP endpoint, spoken to as a client would: JSON-RPC over POST /api/mcp with an API key.
 * Docker is faked; the tools go through the real routes, scopes and job system.
 */
import { test, expect, describe, beforeAll, afterAll, beforeEach, afterEach, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { mkdir, rm } from "node:fs/promises";
import { createApp } from "../src/app";
import { db } from "../src/db/index";
import { apiKeys, users } from "../src/db/schema";
import { UserStore } from "../src/stores/user-store";
import { StackStore } from "../src/stores/stack-store";
import { jobs, processRunner } from "../src/lib/jobs";
import { stackDir } from "../src/lib/stack-ops";
import { commands } from "../src/lib/commands";
import { DockerClient } from "../src/lib/docker";
import { ports as portProvider } from "../src/lib/providers/ports";
import { TEST_JWT, extractCookie } from "./helpers";
import { resultOf } from "../src/lib/mcp-tools";
import { reservePaths } from "../src/lib/path-reservations";

const app = createApp(TEST_JWT);
const username = `mcp-${crypto.randomUUID().slice(0, 8)}`;
const password = "mcp-password-1";
const STACK = "mcp-test";
let cookie = "";
let userId = 0;
const keys: Record<"read" | "operate" | "full", string> = { read: "", operate: "", full: "" };

const request = (path: string, init: RequestInit = {}) => app.handle(new Request(`http://localhost${path}`, init));

beforeAll(async () => {
  const user = await UserStore.create(username, password);
  userId = user.id;
  const login = await request("/api/auth/login", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password }),
  });
  cookie = extractCookie(login).cookie;
  for (const scope of ["read", "operate", "full"] as const) {
    const res = await request("/api/api-keys", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: `mcp-${scope}`, scope, expiresInDays: null, password }),
    });
    keys[scope] = (await res.json() as { key: string }).key;
  }
});

afterAll(async () => {
  await rm(stackDir(STACK), { recursive: true, force: true });
  await StackStore.delete(STACK);
  await db.delete(apiKeys).where(eq(apiKeys.userId, userId));
  await db.delete(users).where(eq(users.id, userId));
});

// Docker faked as in the install-route tests: commands succeed, nothing runs.
const spies: Array<{ mockRestore: () => void }> = [];
beforeEach(() => {
  spies.push(spyOn(commands, "isAvailable").mockResolvedValue(true));
  spies.push(spyOn(processRunner, "capture").mockResolvedValue({ code: 0, stdout: '{"services":{}}', stderr: "" }));
  spies.push(spyOn(processRunner, "run").mockResolvedValue(0));
  spies.push(spyOn(DockerClient, "hasComposeDrift").mockResolvedValue(false));
  spies.push(spyOn(DockerClient, "listProjectContainers").mockResolvedValue({ ok: true, data: [] }));
  spies.push(spyOn(DockerClient, "listContainers").mockResolvedValue({ ok: true, data: [] }));
  spies.push(spyOn(portProvider, "listeners").mockResolvedValue([]));
});
afterEach(() => { while (spies.length) spies.pop()!.mockRestore(); });

let nextId = 1;

/** One JSON-RPC call to the MCP endpoint with `key`; the raw response. */
function post(key: string | null, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return request("/api/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
}

/** A JSON-RPC call's result, failing the test on a protocol error. */
async function rpc<T>(key: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
  const res = await post(key, method, params);
  expect(res.status).toBe(200);
  const body = await res.json() as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(`JSON-RPC error: ${body.error.message}`);
  return body.result as T;
}

interface ToolResult { isError?: boolean; content: Array<{ type: string; text: string }> }
const callTool = (key: string, name: string, args: Record<string, unknown> = {}) =>
  rpc<ToolResult>(key, "tools/call", { name, arguments: args });
const toolNames = async (key: string) =>
  (await rpc<{ tools: Array<{ name: string }> }>(key, "tools/list")).tools.map(t => t.name).sort();

describe("the endpoint", () => {
  test("introduces itself as anpan-os, with instructions", async () => {
    const result = await rpc<{ serverInfo: { name: string }; instructions?: string }>(keys.read, "initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" },
    });
    expect(result.serverInfo.name).toBe("anpan-os");
    expect(result.instructions).toContain("instead of running docker");
  });

  test("needs an API key: a browser session is refused", async () => {
    expect((await post(null, "tools/list")).status).toBe(401);
    const withCookie = await request("/api/mcp", {
      method: "POST",
      headers: { cookie, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(withCookie.status).toBe(401);
  });

  test("offers no event stream and keeps no sessions: GET and DELETE are 405", async () => {
    const headers = { authorization: `Bearer ${keys.read}` };
    expect((await request("/api/mcp", { headers })).status).toBe(405);
    expect((await request("/api/mcp", { method: "DELETE", headers })).status).toBe(405);
  });
});

describe("tools by scope", () => {
  test("a read key gets the reading tools only", async () => {
    const names = await toolNames(keys.read);
    expect(names).toContain("list_stacks");
    expect(names).toContain("wait_for_job");
    expect(names).not.toContain("install_stack");
    expect(names).not.toContain("delete_stack");
  });

  test("an operate key can change stacks but not delete them", async () => {
    const names = await toolNames(keys.operate);
    for (const n of ["install_stack", "install_app_store_app", "start_stack", "stop_stack", "update_stack_images", "cancel_job", "forget_missing_stack"]) {
      expect(names).toContain(n);
    }
    expect(names).not.toContain("delete_stack");
  });

  test("a full key also gets delete_stack", async () => {
    expect(await toolNames(keys.full)).toContain("delete_stack");
  });

  test("a tool outside the key's scope cannot be called", async () => {
    const result = await callTool(keys.read, "install_stack", { name: STACK, compose: "services: {}" });
    expect(result.isError).toBe(true);
  });
});

describe("start while the stack is being stopped", () => {
  test("is refused until the stop has finished", async () => {
    await mkdir(stackDir(STACK), { recursive: true });
    await Bun.write(`${stackDir(STACK)}/docker-compose.yml`, "services:\n  web:\n    image: nginx\n");
    const held = jobs.hold(STACK, "all");
    if (!held.ok) throw new Error("not held");
    try {
      const result = await callTool(keys.operate, "start_stack", { name: STACK, wait_seconds: 0 });
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain("409");
    } finally {
      held.release();
    }
  });
});

describe("start while another app's restore holds its folder", () => {
  test("is refused, naming the restore", async () => {
    await mkdir(stackDir(STACK), { recursive: true });
    await Bun.write(`${stackDir(STACK)}/docker-compose.yml`, "services:\n  web:\n    image: nginx\n");
    const folder = `/tmp/anpan-mcp-test-${process.pid}`;
    // Compose's resolved file says the stack mounts `folder`.
    spies.push(spyOn(processRunner, "capture").mockResolvedValue({
      code: 0, stdout: JSON.stringify({ services: { web: { volumes: [{ type: "bind", source: folder, target: "/data" }] } } }), stderr: "",
    }));
    const held = reservePaths("other-app", "restore", [folder]);
    if (!held.ok) throw new Error("not reserved");
    try {
      const result = await callTool(keys.operate, "start_stack", { name: STACK, wait_seconds: 10 });
      expect(result.isError).toBe(true);
      const body = JSON.parse(result.content[0]!.text) as { job: { status: string; error: string } };
      expect(body.job.status).toBe("failed");
      expect(body.job.error).toContain("restore of other-app");
    } finally {
      held.release();
    }
  });
});

describe("calling tools", () => {
  test("a command that fails behind a success status is a tool error", () => {
    // down and restart answer 200 with { ok: false } when Compose exits non-zero.
    const failedCommand = resultOf(200, { ok: false, error: "no such service" });
    expect(failedCommand.isError).toBe(true);
    expect((failedCommand.content[0] as { text: string }).text).toBe("HTTP 200: no such service");
    expect(resultOf(200, { ok: true }).isError).toBeFalsy();
    expect(resultOf(422, { error: "Invalid stack name" }).isError).toBe(true);
  });

  test("a refusal from the API comes back as a tool error naming its status", async () => {
    const result = await callTool(keys.read, "get_job", { id: "no-such-job" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("HTTP 404");
  });

  test("install_stack installs through the real route, waits for the job, and is logged under the key", async () => {
    await rm(stackDir(STACK), { recursive: true, force: true });
    const log = spyOn(console, "log");
    try {
      const result = await callTool(keys.operate, "install_stack", {
        name: STACK, compose: "services:\n  web:\n    image: nginx\n", title: "MCP Test", wait_seconds: 30,
      });
      expect(result.isError).toBeFalsy();
      const body = JSON.parse(result.content[0]!.text) as { job: { status: string; title: string } };
      expect(body.job.status).toBe("done");
      expect(body.job.title).toContain(STACK);
      expect(await Bun.file(`${stackDir(STACK)}/docker-compose.yml`).exists()).toBe(true);
      expect((await StackStore.findById(STACK))?.title).toBe("MCP Test");

      const lines = log.mock.calls.map(c => String(c[0]));
      expect(lines.some(l => l.includes("[api-key] mcp-operate") && l.includes("POST /api/compose/stacks"))).toBe(true);
      expect(lines.some(l => l.includes("/api/mcp"))).toBe(false);
    } finally {
      log.mockRestore();
    }
  });

  test("get_stack with include_env returns .env and the other env files, each by its own path", async () => {
    await rm(stackDir(STACK), { recursive: true, force: true });
    await mkdir(stackDir(STACK), { recursive: true });
    await Bun.write(`${stackDir(STACK)}/docker-compose.yml`, "services:\n  web:\n    image: nginx\n");
    await Bun.write(`${stackDir(STACK)}/.env`, "A=1\n");
    await Bun.write(`${stackDir(STACK)}/gopeed.env`, "TOKEN=1\n");
    const result = await callTool(keys.read, "get_stack", { name: STACK, include_env: true });
    expect(result.isError).toBeFalsy();
    const body = JSON.parse(result.content[0]!.text) as { env: string | null; env_files: Record<string, string | null> | null };
    expect(body.env).toBe("A=1\n");
    expect(body.env_files).toEqual({ "gopeed.env": "TOKEN=1\n" });
  });

  /** The stack's compose file, so a start test does not rely on the install test running first. */
  async function haveStack(): Promise<void> {
    await mkdir(stackDir(STACK), { recursive: true });
    await Bun.write(`${stackDir(STACK)}/docker-compose.yml`, "services:\n  web:\n    image: nginx\n");
  }

  test("start_stack brings the stack up as a job", async () => {
    await haveStack();
    const result = await callTool(keys.operate, "start_stack", { name: STACK, wait_seconds: 30 });
    expect(result.isError).toBeFalsy();
    const body = JSON.parse(result.content[0]!.text) as { job: { status: string; title: string } };
    expect(body.job).toMatchObject({ status: "done", title: `Start ${STACK}` });
  });

  test("a job still running after the wait is reported as running, not as an error", async () => {
    await haveStack();
    let release = () => {};
    const gate = new Promise<number>(r => { release = () => r(0); });
    spies.push(spyOn(processRunner, "run").mockImplementation(() => gate));
    const result = await callTool(keys.operate, "start_stack", { name: STACK, wait_seconds: 0 });
    release();
    expect(result.isError).toBeFalsy();
    const body = JSON.parse(result.content[0]!.text) as { job: { id: string; status: string }; note?: string };
    expect(body.job.status).toBe("running");
    expect(body.note).toContain("wait_for_job");
    const after = await callTool(keys.read, "wait_for_job", { id: body.job.id, wait_seconds: 10 });
    expect(JSON.parse(after.content[0]!.text).job.status).toBe("done");
  });
});
