import { Elysia, sse } from "elysia";
import { authGuard } from "./authGuard";
import { jobs, type JobEvent, type JobKind, type JobSummary } from "../lib/jobs";
import { Broadcast, mergeStreams } from "../lib/broadcast";
import { keyMayReachJob } from "../lib/api-key-scope";
import type { ApiKeyIdentity } from "../lib/api-key-auth";

/**
 * Whether the caller may see, or cancel, a job of `kind`. A browser session reaches every job;
 * a key reaches what its scope allows in the job's area (see JOB_KIND_AREA), so a read or
 * operate key never learns of a compress or extract, whose title and log name files.
 */
function mayReach(apiKey: ApiKeyIdentity | null, kind: JobKind, action: "see" | "cancel"): boolean {
  return apiKey === null || keyMayReachJob(apiKey.scope, kind, action);
}

/**
 * Job routes: follow and cancel the stack operations that run in the server.
 *
 * GET  /api/jobs            — every job held, newest first
 * GET  /api/jobs/stream     — SSE: a snapshot of all jobs, then job and log events
 * GET  /api/jobs/:id        — one job with the log lines held so far
 * POST /api/jobs/:id/cancel — stop a running job
 *
 * A job is started by the route for its operation (install, redeploy, update, migrate,
 * repair), which answers 202 with the job. These routes only watch.
 *
 * A job the caller may not see (see mayReach) is left out of the list and the stream, and
 * answers 404 to GET /:id and to cancel exactly as a job that does not exist, so its id
 * confirms nothing either.
 */
export function jobsPlugin(jwtSecret: string) {
  return new Elysia({ prefix: "/api/jobs" })
    .use(authGuard(jwtSecret))

    .get("/", ({ apiKey }) => ({ jobs: jobs.list().filter(j => mayReach(apiKey, j.kind, "see")) }), {
      detail: { summary: "List jobs, newest first" },
    })

    /**
     * Attach before taking the snapshot, as the update-check stream does: anything published
     * while the snapshot is read is then queued for this client rather than lost.
     *
     * Log events carry a sequence number. A client showing one job's log reads it with
     * GET /:id and keeps only the streamed lines past the last one it has.
     *
     * A log event names only its job's id, so the stream remembers which jobs this caller may
     * see: those in the snapshot, and each whose job event it passed. A job's first event is
     * published before any of its log lines, and the subscription is attached before the
     * snapshot is read, so every line this client receives belongs to a job already judged;
     * a line for any other id is dropped.
     */
    .get("/stream", async function*({ request, apiKey }) {
      const subscription = jobs.attach(request.signal);
      const keepalive = new Broadcast<JobEvent>();
      const timer = setInterval(() => keepalive.publish({ type: "heartbeat" }), 25_000);
      request.signal.addEventListener("abort", () => { clearInterval(timer); keepalive.closeAll(); }, { once: true });

      // A subscriber that falls too far behind is dropped by the broadcast. The keepalive
      // must stop with it, so the response ends and the client reconnects for a fresh
      // snapshot, rather than staying open on heartbeats alone and missing every job event.
      async function* jobEvents(): AsyncGenerator<JobEvent> {
        try { yield* subscription.events; } finally { keepalive.closeAll(); }
      }

      const shown = new Set<string>();
      try {
        const snapshot = jobs.list().filter(j => mayReach(apiKey, j.kind, "see"));
        for (const job of snapshot) shown.add(job.id);
        yield sse({ data: { type: "snapshot" as const, jobs: snapshot } satisfies { type: "snapshot"; jobs: JobSummary[] } });
        for await (const event of mergeStreams(jobEvents(), keepalive.attach(request.signal).events)) {
          if (event.type === "job") {
            if (!mayReach(apiKey, event.job.kind, "see")) continue;
            shown.add(event.job.id);
          } else if (event.type === "log" && !shown.has(event.jobId)) {
            continue;
          }
          yield sse({ data: event });
        }
      } finally {
        clearInterval(timer);
        keepalive.closeAll();
        subscription.detach();
      }
    }, {
      detail: { summary: "Follow jobs as server-sent events" },
    })

    .get("/:id", ({ params, set, apiKey }) => {
      const found = jobs.get(params.id);
      if (!found || !mayReach(apiKey, found.job.kind, "see")) { set.status = 404; return { error: "No such job (finished jobs are kept for a while only)" }; }
      return found;
    }, {
      detail: { summary: "One job, with the log lines held so far" },
    })

    .post("/:id/cancel", ({ params, set, apiKey }) => {
      const found = jobs.get(params.id);
      if (!found || !mayReach(apiKey, found.job.kind, "see")) { set.status = 404; return { error: "No such job" }; }
      // Seen but not to be stopped by this key. Today the guard has already turned such a key
      // away (cancel is a POST under /api/jobs, which needs operate, and a files job needs
      // full to be seen at all); kept so a new area cannot let a key see a job and stop it.
      if (!mayReach(apiKey, found.job.kind, "cancel")) {
        set.status = 403; return { error: `This API key's scope (${apiKey?.scope}) does not allow cancelling this job` };
      }
      const answer = jobs.cancel(params.id);
      if (answer === "finished") { set.status = 409; return { error: "The job has already finished" }; }
      if (answer === "committed") { set.status = 409; return { error: "Too late to cancel: the job is putting its result in place" }; }
      return { ok: true };
    }, {
      detail: { summary: "Cancel a running job" },
    });
}
