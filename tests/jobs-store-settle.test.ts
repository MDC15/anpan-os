import { test, expect, beforeAll, afterAll } from "bun:test";
import type { JobKind, JobSummary } from "../src/public/app/stores/jobsStore";

/**
 * When a job ends, the jobs store reloads the stacks list, which makes the server query
 * Docker and record every stack's metadata. Jobs that never touch a stack (a Files compress
 * or extract, an imported backup) must not cause that; jobs that run Compose still must.
 * These drive the real store over a fake job stream with the network replaced.
 */

let stacksRequests = 0;
let push: (event: unknown) => void = () => {};
const realFetch = globalThis.fetch;

beforeAll(() => {
  globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    if (url.pathname === "/api/jobs/stream") {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          push = event => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          req.signal.addEventListener("abort", () => { try { controller.close(); } catch { /* closed */ } });
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    if (url.pathname === "/api/docker/stacks") { stacksRequests++; return Response.json([]); }
    return Response.json({ error: "offline" }, { status: 401 });
  }) as unknown as typeof fetch;
});

afterAll(async () => {
  const { useJobsStore } = await import("../src/public/app/stores/jobsStore");
  useJobsStore.getState().disconnect();
  globalThis.fetch = realFetch;
});

/** Poll until `cond` holds, or give up after `ms`. */
async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(10)) if (cond()) return true;
  return cond();
}

function job(id: string, kind: JobKind, status: JobSummary["status"]): JobSummary {
  return {
    id, kind, title: kind, stack: kind === "redeploy" ? "web" : null, status,
    step: "", progress: null, startedAt: 1, finishedAt: status === "running" ? null : 2, error: null, lines: 0,
  };
}

test("an archive or import job's end does not reload stacks; a stack job's end does", async () => {
  const { useJobsStore } = await import("../src/public/app/stores/jobsStore");
  const store = useJobsStore.getState();
  store.connect();
  expect(await waitFor(() => useJobsStore.getState().connected, 2_000)).toBe(true);

  const quiet: [string, JobKind][] = [["settle-c", "compress"], ["settle-x", "extract"], ["settle-i", "backup-import"]];
  push({ type: "snapshot", jobs: [...quiet.map(([id, kind]) => job(id, kind, "running")), job("settle-r", "redeploy", "running")] });
  expect(await waitFor(() => Object.keys(useJobsStore.getState().jobs).length === 4, 2_000)).toBe(true);

  for (const [id, kind] of quiet) push({ type: "job", job: job(id, kind, "done") });
  expect(await waitFor(() => quiet.every(([id]) => useJobsStore.getState().jobs[id]?.status === "done"), 2_000)).toBe(true);
  await Bun.sleep(50);   // room for a reload, had one been started
  expect(stacksRequests).toBe(0);

  push({ type: "job", job: job("settle-r", "redeploy", "done") });
  expect(await waitFor(() => stacksRequests === 1, 2_000)).toBe(true);

  // Once per job: a repeated end event does not reload again.
  push({ type: "job", job: job("settle-r", "redeploy", "done") });
  await Bun.sleep(50);
  expect(stacksRequests).toBe(1);
});
