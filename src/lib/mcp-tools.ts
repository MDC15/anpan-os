/**
 * The MCP tools anpan-os offers agents, and the server that serves them.
 *
 * Each tool is a thin call into an existing API route, made in-process with the caller's
 * own API key. So a tool can do exactly what that key could do with the route directly:
 * the key's scope, the audit log, the job system and the stack locks all apply unchanged,
 * and there is no second set of permissions to keep in step. A key whose scope does not
 * cover a tool's route does not see the tool at all.
 *
 * The set is chosen for what an agent managing apps needs, not one tool per route: files,
 * Samba, power, prune, backups and accounts are left out.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { keyMayAccess, type ApiKeyScope } from "./api-key-scope";

/** One call into the API, made in-process: the answer's status and its parsed body. */
export type ApiCall = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: unknown }>;

/** What a job looks like in the API's answers. Mirrors JobSummary in lib/jobs. */
interface JobLike {
  id: string;
  title: string;
  status: string;
  step: string;
  error: string | null;
  progress: { done: number; total: number } | null;
}

/**
 * Longest wait a tool will make for a job before answering with its progress so far. Under
 * a minute: the answer is sent only when the tool returns, and Claude Code gives up on a
 * response that has not started within 60 seconds. A longer job is followed by calling
 * wait_for_job again.
 */
export const MAX_WAIT_SECONDS = 45;
/** Log lines returned with a job. */
const LOG_TAIL = 60;

const INSTRUCTIONS = `This server is anpan-os, a home server that runs apps as Docker Compose stacks.
Use these tools to inspect and change stacks instead of running docker or docker compose directly:
changes made around anpan-os leave its records (tiles, update checks, the managed compose folder) out of step.
Installs, deploys, updates and starts run as jobs on the server; the tools wait for them up to a limit and
return the job's state and log. If a job is still running, call wait_for_job with its id.
Stack names are lowercase letters, digits, "-" and "_", starting with a letter or digit.`;

/** A tool's answer: the data as JSON text. */
function ok(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

/** A refusal or failure from the API, as a tool error the agent can read and act on. */
function failed(status: number, body: unknown): CallToolResult {
  const reason = typeof body === "object" && body !== null && "error" in body
    ? String((body as { error: unknown }).error)
    : typeof body === "string" ? body : JSON.stringify(body);
  return { isError: true, content: [{ type: "text", text: `HTTP ${status}: ${reason}` }] };
}

/** Call `method path`, and answer with `shape(body)` on success or the error on failure. */
async function relay(call: ApiCall, method: string, path: string, body?: unknown, shape: (b: unknown) => unknown = b => b): Promise<CallToolResult> {
  const res = await call(method, path, body);
  return resultOf(res.status, res.body, shape);
}

/**
 * A route's answer as a tool result: an error for a failure status, and for a success
 * status carrying `ok: false` too (down and restart answer so when Compose exits non-zero).
 */
export function resultOf(status: number, body: unknown, shape: (b: unknown) => unknown = b => b): CallToolResult {
  if (status >= 400) return failed(status, body);
  if (typeof body === "object" && body !== null && (body as { ok?: unknown }).ok === false) return failed(status, body);
  return ok(shape(body));
}

/** A job's state and the end of its log. */
async function jobState(call: ApiCall, id: string): Promise<{ job: JobLike; log: string[] } | { error: CallToolResult }> {
  const res = await call("GET", `/api/jobs/${encodeURIComponent(id)}`);
  if (res.status >= 400) return { error: failed(res.status, res.body) };
  const body = res.body as { job: JobLike; log: string[] };
  return { job: body.job, log: body.log.slice(-LOG_TAIL) };
}

/**
 * Wait up to `seconds` for job `id` to end, then answer with its state. A job still running
 * is not an error: the answer says so, and wait_for_job carries on from there.
 */
async function awaitJob(call: ApiCall, id: string, seconds: number): Promise<CallToolResult> {
  const deadline = Date.now() + Math.min(Math.max(seconds, 0), MAX_WAIT_SECONDS) * 1000;
  for (;;) {
    const state = await jobState(call, id);
    if ("error" in state) return state.error;
    const { job, log } = state;
    const running = job.status === "running";
    if (!running || Date.now() >= deadline) {
      const result = ok({
        job: { id: job.id, title: job.title, status: job.status, step: job.step, progress: job.progress, error: job.error },
        log,
        ...(running ? { note: `Still running: call wait_for_job with id "${job.id}" to keep waiting.` } : {}),
      });
      // A job that failed is the tool's failure too, so the agent does not read it as done.
      return job.status === "failed" || job.status === "cancelled" ? { ...result, isError: true } : result;
    }
    await Bun.sleep(1000);
  }
}

/** Start a job through `method path`, then wait for it as `awaitJob` does. */
async function startJob(call: ApiCall, method: string, path: string, body: unknown, seconds: number): Promise<CallToolResult> {
  const res = await call(method, path, body);
  const job = (res.body as { job?: JobLike } | null)?.job;
  // 409 with a job: another job holds the stack. Say which, and that it can be waited for.
  if (res.status >= 400) {
    if (res.status === 409 && job) {
      return { isError: true, content: [{ type: "text", text: `HTTP 409: "${job.title}" (job ${job.id}) is already working on this stack. Wait for it with wait_for_job, then try again.` }] };
    }
    return failed(res.status, res.body);
  }
  if (!job) return ok(res.body);
  return awaitJob(call, job.id, seconds);
}

/** Read an event-stream body into the `data:` payloads it carried. */
function sseData(text: string): unknown[] {
  return text.split("\n")
    .filter(line => line.startsWith("data:"))
    .map(line => { try { return JSON.parse(line.slice(5).trim()); } catch { return null; } })
    .filter(Boolean);
}

const stackName = z.string().min(1).max(64).describe("The stack's name (its Compose project name).");
const waitSeconds = z.number().int().min(0).max(MAX_WAIT_SECONDS).default(25)
  .describe(`How long to wait for the job before answering, in seconds (0 to ${MAX_WAIT_SECONDS}).`);
const path = (s: string) => encodeURIComponent(s);
const envFilesInput = z.record(z.string(), z.string()).optional()
  .describe("Other env files to write, by name (e.g. {\"gopeed.env\": \"KEY=value\\n\"}), for services that read them through env_file:. Names are plain and end in .env; .env itself goes in env. Files not named are left as they are.");

/**
 * The stack's env files other than `.env`, by name, as the env file routes give them; null
 * when they cannot be listed. A file that cannot be read (a link, say) maps to null.
 */
async function otherEnvFiles(call: ApiCall, name: string): Promise<Record<string, string | null> | null> {
  const list = await call("GET", `/api/compose/stacks/${path(name)}/envfiles`);
  if (list.status >= 400) return null;
  const files = ((list.body as { files?: string[] }).files ?? []).filter(f => f !== ".env");
  const out: Record<string, string | null> = {};
  for (const file of files) {
    const res = await call("GET", `/api/compose/stacks/${path(name)}/envfile?file=${path(file)}`);
    out[file] = res.status < 400 ? (res.body as { content?: string }).content ?? null : null;
  }
  return out;
}

/** A tool, and the route that decides which keys may use it. */
interface ToolSpec {
  name: string;
  /** The route the tool calls, with a sample path: a key whose scope refuses it does not get the tool. */
  route: { method: string; path: string };
  register: (server: McpServer, call: ApiCall) => void;
}

// destructiveHint follows the protocol's meaning: false only for tools that add and never
// remove, replace or interrupt. Stopping, restarting and recreating containers are not that.
const TOOLS: ToolSpec[] = [
  // ── Reading ───────────────────────────────────────────────────────────────
  {
    name: "list_stacks",
    route: { method: "GET", path: "/api/docker/stacks" },
    register: (server, call) => server.registerTool("list_stacks", {
      title: "List stacks",
      description: "Every app (Compose stack) on the server, with its state (running, partial, stopped) and its services' states and images.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    }, () => relay(call, "GET", "/api/docker/stacks", undefined, body => (body as Array<Record<string, unknown>>).map(s => ({
      name: s.name,
      title: (s.meta as { title?: string } | null)?.title ?? null,
      state: s.state,
      managedBy: s.origin ?? "docker only",
      services: (s.services as Array<{ service: string; image: string; state: string }>).map(v => ({ service: v.service, image: v.image, state: v.state })),
    })))),
  },
  {
    name: "get_stack",
    route: { method: "GET", path: "/api/compose/stacks/x/file" },
    register: (server, call) => server.registerTool("get_stack", {
      title: "Get a stack's compose file",
      description: "A stack's compose file (docker-compose.yml) and its containers. Set include_env to also return its .env and its other env files (*.env, read by services through env_file:), which may hold secrets.",
      inputSchema: { name: stackName, include_env: z.boolean().default(false).describe("Also return the stack's .env and other *.env files.") },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }, async ({ name, include_env }) => {
      const file = await call("GET", `/api/compose/stacks/${path(name)}/file`);
      if (file.status >= 400) return failed(file.status, file.body);
      const containers = await call("GET", `/api/compose/stacks/${path(name)}/containers`);
      const env = include_env ? await call("GET", `/api/compose/stacks/${path(name)}/envfile`) : null;
      return ok({
        compose: file.body,
        containers: containers.status < 400 ? containers.body : null,
        ...(env ? {
          env: env.status < 400 ? (env.body as { content?: string }).content ?? null : null,
          env_files: await otherEnvFiles(call, name),
        } : {}),
      });
    }),
  },
  {
    name: "stack_logs",
    route: { method: "GET", path: "/api/compose/stacks/x/logs" },
    register: (server, call) => server.registerTool("stack_logs", {
      title: "Stack logs",
      description: "The last 100 log lines of each of a stack's containers.",
      inputSchema: { name: stackName },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }, ({ name }) => relay(call, "GET", `/api/compose/stacks/${path(name)}/logs`, undefined, body => (body as { logs?: string }).logs ?? body)),
  },
  {
    name: "list_missing_stacks",
    route: { method: "GET", path: "/api/docker/stacks/missing" },
    register: (server, call) => server.registerTool("list_missing_stacks", {
      title: "List missing stacks",
      description: "Stacks anpan-os has records for but Docker no longer runs (removed outside anpan-os). forget_missing_stack clears one.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    }, () => relay(call, "GET", "/api/docker/stacks/missing")),
  },
  {
    name: "system_status",
    route: { method: "GET", path: "/api/system/info" },
    register: (server, call) => server.registerTool("system_status", {
      title: "System status",
      description: "anpan-os version, the host's CPU, memory and disks, and Docker totals (containers, images, volumes).",
      annotations: { readOnlyHint: true, openWorldHint: false },
    }, async () => {
      const [info, stats, docker] = await Promise.all([
        call("GET", "/api/system/info"), call("GET", "/api/system/stats"), call("GET", "/api/docker/summary"),
      ]);
      if (info.status >= 400) return failed(info.status, info.body);
      return ok({ info: info.body, stats: stats.status < 400 ? stats.body : null, docker: docker.status < 400 ? docker.body : null });
    }),
  },
  {
    name: "list_ports",
    route: { method: "GET", path: "/api/ports" },
    register: (server, call) => server.registerTool("list_ports", {
      title: "List ports",
      description: "Ports listening on the host and which container or process holds each. Check before choosing ports for a new stack.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    }, () => relay(call, "GET", "/api/ports")),
  },
  {
    name: "search_app_store",
    route: { method: "GET", path: "/api/app-store/apps" },
    register: (server, call) => server.registerTool("search_app_store", {
      title: "Search the App Store",
      description: "Search the App Store (the CasaOS-compatible app repositories added in anpan-os) by name, title, description or category. Install one with install_app_store_app.",
      inputSchema: {
        query: z.string().default("").describe("Words to look for; empty lists everything."),
        limit: z.number().int().min(1).max(100).default(20),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ query, limit }) => {
      const res = await call("GET", "/api/app-store/apps");
      if (res.status >= 400) return failed(res.status, res.body);
      const events = sseData(typeof res.body === "string" ? res.body : "") as Array<{ apps?: Array<Record<string, unknown>>; errors?: string[] }>;
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      const apps = events.flatMap(e => e.apps ?? []).filter(a => {
        const text = [a.appName, a.title, a.tagline, a.description, a.category].join(" ").toLowerCase();
        return words.every(w => text.includes(w));
      });
      return ok({
        apps: apps.slice(0, limit).map(a => ({ repoId: a.repoId, appName: a.appName, title: a.title, tagline: a.tagline, category: a.category })),
        total: apps.length,
        errors: events.flatMap(e => e.errors ?? []),
      });
    }),
  },
  {
    name: "get_app_store_compose",
    route: { method: "GET", path: "/api/app-store/apps/1/x/compose" },
    register: (server, call) => server.registerTool("get_app_store_compose", {
      title: "Get an App Store app's compose file",
      description: "An App Store app's compose file, ready to install (its /DATA/AppData volumes already point at this server's data folder), and its tile settings.",
      inputSchema: { repoId: z.number().int().describe("From search_app_store."), appName: z.string().describe("From search_app_store.") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    }, ({ repoId, appName }) => relay(call, "GET", `/api/app-store/apps/${repoId}/${path(appName)}/compose`)),
  },
  {
    name: "get_job",
    route: { method: "GET", path: "/api/jobs/x" },
    register: (server, call) => server.registerTool("get_job", {
      title: "Get a job",
      description: `A job's state and the last ${LOG_TAIL} lines of its log, without waiting.`,
      inputSchema: { id: z.string().describe("The job's id.") },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }, async ({ id }) => {
      const state = await jobState(call, id);
      return "error" in state ? state.error : ok(state);
    }),
  },

  // ── Changing stacks ───────────────────────────────────────────────────────
  {
    name: "install_stack",
    route: { method: "POST", path: "/api/compose/stacks" },
    register: (server, call) => server.registerTool("install_stack", {
      title: "Install a stack",
      description: "Install a new stack from a compose file, as a job: anpan-os writes the compose file, .env and tile settings, checks the file and its ports, creates data folders, and starts it. A failed install removes what it created. Refused if the name is taken.",
      inputSchema: {
        name: stackName,
        compose: z.string().min(1).describe("The docker-compose.yml content."),
        env: z.string().optional().describe("The .env content, if any."),
        env_files: envFilesInput,
        title: z.string().optional().describe("The app's name on its dashboard tile."),
        wait_seconds: waitSeconds,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    }, ({ name, compose, env, env_files, title, wait_seconds }) =>
      startJob(call, "POST", "/api/compose/stacks", { name, content: compose, env, envFiles: env_files, meta: title ? { title } : undefined }, wait_seconds)),
  },
  {
    name: "install_app_store_app",
    route: { method: "POST", path: "/api/compose/stacks" },
    register: (server, call) => server.registerTool("install_app_store_app", {
      title: "Install an App Store app",
      description: "Install an app from the App Store, as the dashboard's Install button does: its compose file with volumes under this server's data folder, its tile settings, and $AppID/$PUID/$PGID/$TZ filled in.",
      inputSchema: {
        repoId: z.number().int().describe("From search_app_store."),
        appName: z.string().describe("From search_app_store."),
        name: stackName.optional().describe("The stack's name; defaults to the app's name, lowercased."),
        wait_seconds: waitSeconds,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    }, async ({ repoId, appName, name, wait_seconds }) => {
      const app = await call("GET", `/api/app-store/apps/${repoId}/${path(appName)}/compose`);
      if (app.status >= 400) return failed(app.status, app.body);
      const { content, meta } = app.body as { content: string; meta?: unknown };
      const stack = name ?? appName.toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/^[^a-z0-9]+/, "");
      return startJob(call, "POST", "/api/compose/stacks", { name: stack, content, meta }, wait_seconds);
    }),
  },
  {
    name: "update_stack_file",
    route: { method: "PUT", path: "/api/compose/stacks/x/file" },
    register: (server, call) => server.registerTool("update_stack_file", {
      title: "Change a stack's compose file",
      description: "Replace a stack's compose file (and optionally its .env and other env files) and redeploy it, as a job. The new files are checked first; if they are refused, the old files stay.",
      inputSchema: {
        name: stackName,
        compose: z.string().min(1).describe("The full new docker-compose.yml content."),
        env: z.string().optional().describe("The full new .env content; omit to keep the current one."),
        env_files: envFilesInput,
        wait_seconds: waitSeconds,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    }, ({ name, compose, env, env_files, wait_seconds }) =>
      startJob(call, "PUT", `/api/compose/stacks/${path(name)}/file`, { content: compose, env, envFiles: env_files }, wait_seconds)),
  },
  {
    name: "update_stack_images",
    route: { method: "POST", path: "/api/compose/stacks/x/pull" },
    register: (server, call) => server.registerTool("update_stack_images", {
      title: "Update a stack's images",
      description: "Pull a stack's images and recreate the containers whose image changed, as a job.",
      inputSchema: { name: stackName, wait_seconds: waitSeconds },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    }, ({ name, wait_seconds }) => startJob(call, "POST", `/api/compose/stacks/${path(name)}/pull`, undefined, wait_seconds)),
  },
  {
    name: "start_stack",
    route: { method: "POST", path: "/api/compose/stacks/x/up" },
    register: (server, call) => server.registerTool("start_stack", {
      title: "Start a stack",
      description: "Bring a stack up from its compose file, as a job: starts stopped containers and creates ones that stop_stack removed.",
      inputSchema: { name: stackName, wait_seconds: waitSeconds },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    }, ({ name, wait_seconds }) => startJob(call, "POST", `/api/compose/stacks/${path(name)}/up`, undefined, wait_seconds)),
  },
  {
    name: "stop_stack",
    route: { method: "POST", path: "/api/compose/stacks/x/down" },
    register: (server, call) => server.registerTool("stop_stack", {
      title: "Stop a stack",
      description: "Stop a stack and remove its containers (docker compose down). Its files, data and named volumes stay; start_stack brings it back.",
      inputSchema: { name: stackName },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    }, ({ name }) => relay(call, "POST", `/api/compose/stacks/${path(name)}/down`)),
  },
  {
    name: "restart_stack",
    route: { method: "POST", path: "/api/compose/stacks/x/restart" },
    register: (server, call) => server.registerTool("restart_stack", {
      title: "Restart a stack",
      description: "Restart a stack's existing containers. To bring back a stopped stack, use start_stack.",
      inputSchema: { name: stackName },
      // Not idempotent: a second call restarts the containers again, interrupting the app.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    }, ({ name }) => relay(call, "POST", `/api/compose/stacks/${path(name)}/restart`)),
  },
  {
    name: "wait_for_job",
    route: { method: "GET", path: "/api/jobs/x" },
    register: (server, call) => server.registerTool("wait_for_job", {
      title: "Wait for a job",
      description: `Wait for a job to finish (up to ${MAX_WAIT_SECONDS} seconds), then return its state and log.`,
      inputSchema: { id: z.string().describe("The job's id."), wait_seconds: waitSeconds },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }, ({ id, wait_seconds }) => awaitJob(call, id, wait_seconds)),
  },
  {
    name: "cancel_job",
    route: { method: "POST", path: "/api/jobs/x/cancel" },
    register: (server, call) => server.registerTool("cancel_job", {
      title: "Cancel a job",
      description: "Stop a running job. A cancelled install removes what it had created.",
      inputSchema: { id: z.string().describe("The job's id.") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    }, ({ id }) => relay(call, "POST", `/api/jobs/${path(id)}/cancel`)),
  },

  // ── Removing (full keys only) ─────────────────────────────────────────────
  {
    name: "delete_stack",
    route: { method: "DELETE", path: "/api/docker/stacks/x" },
    register: (server, call) => server.registerTool("delete_stack", {
      title: "Delete a stack",
      description: "Delete a stack: its containers, its record and its compose folder. Its data folders stay unless named in delete_paths, and each is deleted only if no other app uses it. This cannot be undone.",
      inputSchema: {
        name: stackName,
        delete_paths: z.array(z.string()).default([]).describe("Host data folders of this stack to delete too. Leave empty to keep all data."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    }, ({ name, delete_paths }) => relay(call, "DELETE", `/api/docker/stacks/${path(name)}`, { deletePaths: delete_paths })),
  },
  {
    name: "forget_missing_stack",
    route: { method: "POST", path: "/api/docker/stacks/x/forget" },
    register: (server, call) => server.registerTool("forget_missing_stack", {
      title: "Forget a missing stack",
      description: "Clear anpan-os's record of a stack Docker no longer has (see list_missing_stacks). Touches no files or containers.",
      inputSchema: { name: stackName },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    }, ({ name }) => relay(call, "POST", `/api/docker/stacks/${path(name)}/forget`)),
  },
];

/** The tools a key of `scope` may use: those whose route its scope allows. */
export function toolsFor(scope: ApiKeyScope): string[] {
  return TOOLS.filter(t => keyMayAccess(scope, t.route.method, t.route.path)).map(t => t.name);
}

/** A server offering the tools `scope` may use, each calling the API through `call`. */
export function buildMcpServer(scope: ApiKeyScope, version: string, call: ApiCall): McpServer {
  const server = new McpServer({ name: "anpan-os", version }, { instructions: INSTRUCTIONS });
  for (const tool of TOOLS) {
    if (keyMayAccess(scope, tool.route.method, tool.route.path)) tool.register(server, call);
  }
  return server;
}
