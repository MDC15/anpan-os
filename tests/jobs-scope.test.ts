/**
 * Which callers see which jobs. A compress or extract job names files in its title and log,
 * so only callers that may use /api/files (a full key, a browser session) may see or cancel
 * one; a read or operate key gets no sign it exists. Stack jobs stay visible to every key.
 *
 * The jobs here are started straight on the job manager with bodies that only log and wait,
 * so nothing touches Docker or the file system.
 */
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { eq } from "drizzle-orm";
import { createApp } from "../src/app";
import { db } from "../src/db/index";
import { apiKeys, users } from "../src/db/schema";
import { UserStore } from "../src/stores/user-store";
import { jobs, type JobEvent, type JobKind, type JobSummary } from "../src/lib/jobs";
import { JOB_KIND_AREA, keyMayReachJob } from "../src/lib/api-key-scope";
import { TEST_JWT, extractCookie } from "./helpers";

const app = createApp(TEST_JWT);
const username = `jobscope-${crypto.randomUUID().slice(0, 8)}`;
const password = "jobscope-password-1";
let userId = 0;

type Caller = "read" | "operate" | "full" | "session";
const credentials: Record<Caller, Record<string, string>> = { read: {}, operate: {}, full: {}, session: {} };

/** A file name that must reach no caller below full, in any answer. */
const SECRET = "tax-return-2026.pdf";

const request = (path: string, init: RequestInit = {}) => app.handle(new Request(`http://localhost${path}`, init));

async function call(caller: Caller, method: string, path: string) {
  const res = await request(path, { method, headers: credentials[caller] });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

/** Releases every job this file started that is still waiting. */
const gates: Array<() => void> = [];
const started: string[] = [];

/**
 * Start a job of `kind` that logs a line naming its title, then waits until released or
 * cancelled. Returns its id and the release.
 */
function startJob(kind: JobKind, title: string): { id: string; release: () => void } {
  let release: () => void = () => {};
  const gate = new Promise<void>(r => { release = r; });
  const answer = jobs.start({ kind, title }, async ctx => {
    ctx.log(`working on ${title}`);
    await Promise.race([gate, new Promise<void>(r => ctx.signal.addEventListener("abort", () => r(), { once: true }))]);
    ctx.throwIfCancelled();
  });
  if (!answer.ok) throw new Error("could not start the test job");
  gates.push(release);
  started.push(answer.job.id);
  return { id: answer.job.id, release };
}

async function finished(id: string): Promise<JobSummary> {
  for (let i = 0; i < 400; i++) {
    const job = jobs.get(id)?.job;
    if (job && job.status !== "running") return job;
    await Bun.sleep(5);
  }
  throw new Error("job did not finish");
}

beforeAll(async () => {
  const user = await UserStore.create(username, password);
  userId = user.id;
  const login = await request("/api/auth/login", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password }),
  });
  const cookie = extractCookie(login).cookie;
  credentials.session = { cookie };
  for (const scope of ["read", "operate", "full"] as const) {
    const res = await request("/api/api-keys", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: `jobscope-${scope}`, scope, expiresInDays: null, password }),
    });
    credentials[scope] = { authorization: `Bearer ${(await res.json() as { key: string }).key}` };
  }
});

afterAll(async () => {
  for (const release of gates) release();
  for (const id of started) await finished(id);
  await db.delete(apiKeys).where(eq(apiKeys.userId, userId));
  await db.delete(users).where(eq(users.id, userId));
});

describe("the policy", () => {
  test("files jobs need full to be seen or cancelled; stack jobs follow /api/jobs", () => {
    for (const kind of ["compress", "extract"] as const) {
      expect(JOB_KIND_AREA[kind]).toBe("/api/files");
      for (const action of ["see", "cancel"] as const) {
        expect(keyMayReachJob("read", kind, action)).toBe(false);
        expect(keyMayReachJob("operate", kind, action)).toBe(false);
        expect(keyMayReachJob("full", kind, action)).toBe(true);
      }
    }
    expect(keyMayReachJob("read", "install", "see")).toBe(true);
    expect(keyMayReachJob("read", "install", "cancel")).toBe(false);
    expect(keyMayReachJob("operate", "install", "cancel")).toBe(true);
    expect(keyMayReachJob("bogus", "install", "see")).toBe(false);
  });
});

describe("list and GET /:id", () => {
  test("a read or operate key sees stack jobs only; full and a session see files jobs too", async () => {
    const hidden = [startJob("compress", `Compress ${SECRET}`).id, startJob("extract", `Extract ${SECRET}`).id];
    const stackJob = startJob("update-all", "scope control").id;

    for (const caller of ["read", "operate", "full", "session"] as const) {
      const below = caller === "read" || caller === "operate";
      const list = await call(caller, "GET", "/api/jobs");
      expect(list.status).toBe(200);
      const ids = (list.body.jobs as JobSummary[]).map(j => j.id);
      expect(ids).toContain(stackJob);
      for (const id of hidden) expect(ids.includes(id)).toBe(!below);
      if (below) expect(JSON.stringify(list.body)).not.toContain(SECRET);

      expect((await call(caller, "GET", `/api/jobs/${stackJob}`)).status).toBe(200);
      for (const id of hidden) {
        const one = await call(caller, "GET", `/api/jobs/${id}`);
        if (below) {
          // The same answer as for an id that never existed, so the id confirms nothing.
          expect(one.status).toBe(404);
          expect(one.body).toEqual((await call(caller, "GET", "/api/jobs/never-was")).body);
        } else {
          expect(one.status).toBe(200);
          expect((one.body.log as string[]).join("\n")).toContain(SECRET);
        }
      }
    }
  });
});

describe("cancel", () => {
  test("an operate key cannot cancel a files job: 404 as if unknown, and the job runs on", async () => {
    const { id } = startJob("compress", `Compress ${SECRET}`);
    const refused = await call("operate", "POST", `/api/jobs/${id}/cancel`);
    expect(refused.status).toBe(404);
    expect(refused.body).toEqual((await call("operate", "POST", "/api/jobs/never-was/cancel")).body);
    expect(jobs.get(id)?.job.status).toBe("running");

    // A read key may not cancel anything: the guard refuses it before the job is looked up,
    // the same 403 for this id as for any other.
    const read = await call("read", "POST", `/api/jobs/${id}/cancel`);
    expect(read.status).toBe(403);
    expect(JSON.stringify(read.body)).not.toContain(SECRET);
    expect(jobs.get(id)?.job.status).toBe("running");

    expect((await call("full", "POST", `/api/jobs/${id}/cancel`)).status).toBe(200);
    expect((await finished(id)).status).toBe("cancelled");
  });

  test("a session cancels a files job; an operate key still cancels a stack job", async () => {
    const files = startJob("extract", `Extract ${SECRET}`).id;
    expect((await call("session", "POST", `/api/jobs/${files}/cancel`)).status).toBe(200);
    expect((await finished(files)).status).toBe("cancelled");

    const stack = startJob("update-all", "scope control").id;
    expect((await call("operate", "POST", `/api/jobs/${stack}/cancel`)).status).toBe(200);
    expect((await finished(stack)).status).toBe("cancelled");
  });
});

/** The events of `/api/jobs/stream` as `caller`, parsed, until `until` matches one. */
async function streamUntil(caller: Caller, afterSnapshot: () => void, until: (event: StreamEvent) => boolean): Promise<StreamEvent[]> {
  const controller = new AbortController();
  const res = await app.handle(new Request("http://localhost/api/jobs/stream", { headers: credentials[caller], signal: controller.signal }));
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const events: StreamEvent[] = [];
  let buffer = "";
  try {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      // In-process, Elysia may hand a chunk over as a string rather than bytes.
      buffer += typeof value === "string" ? value : decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = block.split("\n").filter(l => l.startsWith("data:")).map(l => l.slice(5).trim()).join("\n");
        if (!data) continue;
        const event = JSON.parse(data) as StreamEvent;
        events.push(event);
        if (event.type === "snapshot") afterSnapshot();
        if (until(event)) return events;
      }
    }
    throw new Error("the stream did not reach the expected event");
  } finally {
    controller.abort();
  }
}

type StreamEvent = JobEvent | { type: "snapshot"; jobs: JobSummary[] };

describe("the stream", () => {
  /**
   * Opens the stream as `caller` with one files job already running, then starts another and
   * a stack job after the snapshot. The broadcast keeps order, so once the stack job's
   * "done" event arrives every event of the files job started before it has been sent or
   * dropped.
   */
  async function follow(caller: Caller) {
    const before = startJob("compress", `Compress ${SECRET}`).id;
    let during = "";
    let marker = "";
    const events = await streamUntil(caller, () => {
      during = startJob("extract", `Extract ${SECRET}`).id;
      const control = startJob("update-all", "stream control");
      marker = control.id;
      control.release();
    }, event => event.type === "job" && event.job.id === marker && event.job.status === "done");
    const mentions = (id: string) => events.some(e =>
      (e.type === "snapshot" && e.jobs.some(j => j.id === id)) ||
      (e.type === "job" && e.job.id === id) ||
      (e.type === "log" && e.jobId === id));
    return { events, before, during, marker, mentions };
  }

  for (const caller of ["read", "operate"] as const) {
    test(`${caller === "read" ? "a read" : "an operate"} key gets no snapshot entry, job event or log line of a files job`, async () => {
      const { events, before, during, marker, mentions } = await follow(caller);
      expect(mentions(before)).toBe(false);
      expect(mentions(during)).toBe(false);
      expect(JSON.stringify(events)).not.toContain(SECRET);
      // The stack job's own events still come through, log lines included.
      expect(events.some(e => e.type === "log" && e.jobId === marker)).toBe(true);
    });
  }

  for (const caller of ["full", "session"] as const) {
    test(`${caller === "full" ? "a full key" : "a session"} follows files jobs, logs included`, async () => {
      const { events, before, during, mentions } = await follow(caller);
      const snapshot = events.find(e => e.type === "snapshot");
      expect(snapshot?.type === "snapshot" && snapshot.jobs.some(j => j.id === before)).toBe(true);
      expect(mentions(during)).toBe(true);
      expect(events.some(e => e.type === "log" && e.jobId === during && e.line.includes(SECRET))).toBe(true);
    });
  }
});

describe("through MCP", () => {
  let nextId = 1;
  async function tool(caller: "read" | "operate", name: string, args: Record<string, unknown>) {
    const res = await request("/api/mcp", {
      method: "POST",
      headers: { ...credentials[caller], "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }),
    });
    expect(res.status).toBe(200);
    return (await res.json() as { result: { isError?: boolean; content: Array<{ text: string }> } }).result;
  }

  test("the job tools inherit the same answers: a files job is unknown to an operate key", async () => {
    const { id } = startJob("compress", `Compress ${SECRET}`);
    for (const name of ["get_job", "cancel_job"]) {
      const result = await tool("operate", name, { id });
      expect(result.isError).toBe(true);
      expect(result.content.map(c => c.text).join("\n")).toContain("404");
      expect(JSON.stringify(result)).not.toContain(SECRET);
    }
    expect(jobs.get(id)?.job.status).toBe("running");
    const read = await tool("read", "get_job", { id });
    expect(read.isError).toBe(true);
    expect(JSON.stringify(read)).not.toContain(SECRET);
  });
});
