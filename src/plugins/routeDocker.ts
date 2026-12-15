import { Elysia, t } from "elysia";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { authGuard } from "./authGuard";
import { DockerClient } from "../lib/docker";
import { jobs, type JobKind, type JobSummary } from "../lib/jobs";
import { reservePaths } from "../lib/path-reservations";
import { StackStore } from "../stores/stack-store";
import { judgeStackBindPaths, judgeBindPath, otherStacksBindPaths } from "../lib/bind-paths";
import { getDiskUsage, prune, type CleanupCategory } from "../lib/docker-cleanup";
import { config } from "../config";
import { envConfig } from "../env-config";
import { CASAOS_APPS_DIR } from "../lib/platform";
import { findMissingStacks } from "../lib/missing-stacks";
import { STACK_NAME_RE } from "../constants/stack";
import { checkHostLinks, MAX_HOST_LINKS } from "../lib/host-links";

type ComposeOrigin = "managed" | "casaos" | null;

/**
 * Host links as a request body carries them. Only the shape is checked here; what makes a
 * row valid is `checkHostLinks`, which answers 400 naming the row, where a schema failure
 * would be a generic 422.
 */
export const HOST_LINKS_BODY = t.Optional(t.Nullable(t.Array(
  t.Object({
    host: t.String({ description: "Hostname or IP the anpan-os page is opened at, e.g. anpan.example.com (no scheme, port or path)" }),
    url:  t.String({ description: "Full http(s) URL of the app's web UI from that host" }),
  }),
  { description: `Where the web UI is, by how anpan-os was opened; first match wins, at most ${MAX_HOST_LINKS}. Null or [] clears them.` },
)));

/** Cache origin detection results for 5 minutes to avoid subprocess spam on every poll. */
const originCache = new Map<string, { origin: ComposeOrigin; expiresAt: number }>();
const ORIGIN_TTL  = 5 * 60 * 1000;

/**
 * Hold `stack` for a quick action, so no backup or restore claims it until the action is
 * done. A backup stops an app for a cold copy and a restore replaces its files: a
 * container started by hand, or a stack deleted, meanwhile would write into the copy or
 * pull files out from under it. Checking before the action is not enough; the hold lasts
 * through it.
 *
 * Returns the release (a no-op when there is no stack), or the backup or restore already
 * holding it. Another kind of job holding the stack does not stop the action, as before,
 * but the hold is still taken: a backup claiming the stack once that job ends waits for it.
 */
function holdForAction(stack: string | null | undefined): { ok: true; release: () => void } | { ok: false; job: JobSummary } {
  if (!stack) return { ok: true, release: () => {} };
  const held = jobs.hold(stack, BACKUP_KINDS);
  return held.ok ? held : { ok: false, job: held.busyWith };
}

/** Jobs a quick action waits for; any other job on the stack, it runs beside. */
const BACKUP_KINDS: ReadonlySet<JobKind> = new Set(["backup", "restore"]);

/**
 * The compose project container `id` belongs to (null for a container outside Compose), or
 * the error when Docker could not say: the caller must not act then, since the container
 * may belong to an app a backup holds.
 */
async function projectOf(id: string): Promise<{ ok: true; project: string | null } | { ok: false; error: string }> {
  const found = await DockerClient.inspectContainer(id);
  if (!found.ok) return { ok: false, error: found.error };
  return { ok: true, project: found.data.Config.Labels?.["com.docker.compose.project"] ?? null };
}

/** Invalidate a single stack's cached origin (call after create/delete/import). */
export function invalidateOriginCache(name: string) { originCache.delete(name); }

/** Cheaply detect where the compose file for a stack lives. Cached per-name for 5 min. */
async function detectOrigin(name: string, managed: boolean): Promise<ComposeOrigin> {
  if (managed) return "managed";

  const cached = originCache.get(name);
  if (cached && cached.expiresAt > Date.now()) return cached.origin;

  let origin: ComposeOrigin = null;

  const casaosPath = `${CASAOS_APPS_DIR}/${name}/docker-compose.yml`;
  try {
    if (await Bun.file(casaosPath).exists()) { origin = "casaos"; }
  } catch { /* directory not readable */ }

  if (!origin) {
    // Fallback: sudo -n stat handles root-owned CasaOS dirs (wrapped in try/catch in case sudo is unavailable)
    try {
      const stat = await Bun.$`sudo -n stat ${casaosPath}`.quiet().nothrow();
      if (stat.exitCode === 0) origin = "casaos";
    } catch { /* sudo not available or other spawn error */ }
  }

  if (!origin) {
    const managedPath = join(config.composeFolder, name, "docker-compose.yml");
    if (managedPath.startsWith(config.composeFolder)) {
      try {
        if (await Bun.file(managedPath).exists()) origin = "managed";
      } catch { /* ignore */ }
    }
  }

  originCache.set(name, { origin, expiresAt: Date.now() + ORIGIN_TTL });
  return origin;
}

/**
 * Docker management routes — all protected by auth guard.
 *
 * GET   /api/docker/containers
 * GET   /api/docker/containers/:id
 * POST  /api/docker/containers/:id/start
 * POST  /api/docker/containers/:id/stop
 * POST  /api/docker/containers/:id/restart
 * GET   /api/docker/containers/:id/logs
 * GET   /api/docker/info
 * GET   /api/docker/stacks          — live Docker state merged with DB metadata
 * PATCH /api/docker/stacks/:name    — update stack metadata in DB
 */
export function dockerPlugin(jwtSecret: string) {
  return new Elysia({ prefix: "/api/docker" })
    .use(authGuard(jwtSecret))

    .get("/containers", async ({ set }) => {
      const result = await DockerClient.listContainers();
      if (!result.ok) { set.status = 502; return { error: result.error }; }
      return result.data;
    })

    .get("/stacks", async ({ set }) => {
      const listedAt = Date.now();
      const result = await DockerClient.listStacks();
      if (!result.ok) { set.status = 502; return { error: result.error }; }

      // Sync discovered stacks into DB (only seeds icon from Docker label; never overwrites user edits)
      // Wrapped in try/catch so a transient DB error doesn't abort the poll response.
      try {
        await Promise.all(result.data
          // A stack deleted or forgotten while this listing was in flight stays gone.
          .filter(s => !StackStore.deletedSince(s.name, listedAt))
          .map(s => StackStore.upsert({ id: s.name, ...(s.icon ? { icon: s.icon } : {}) })));
      } catch (e) { console.error("[stacks] upsert failed:", e); }

      // Merge live Docker state with DB metadata + compose origin
      let allMeta: Awaited<ReturnType<typeof StackStore.findAll>> = [];
      try {
        allMeta = await StackStore.findAll();
      } catch (e) {
        console.error("[stacks] findAll failed:", e);
        set.status = 500;
        return { error: String(e) };
      }

      const metaMap = new Map(allMeta.map(m => [m.id, m]));

      try {
        return await Promise.all(result.data.map(async s => {
          const row    = metaMap.get(s.name) ?? null;
          const origin = await detectOrigin(s.name, row?.managed ?? false);
          return { ...s, meta: row && StackStore.view(row), origin };
        }));
      } catch (e) {
        console.error("[stacks] origin detection failed:", e);
        set.status = 500;
        return { error: String(e) };
      }
    })

    /**
     * Stacks anpan-os remembers that Docker no longer has.
     *
     * GET /stacks lists only what Docker reports, so these never appear on the home page and
     * cannot be deleted from it. The System Doctor lists them so they can be forgotten.
     */
    .get("/stacks/missing", async ({ set }) => {
      const live = await DockerClient.listStacks();
      // Without a listing every row would look missing, so report the failure instead.
      if (!live.ok) { set.status = 502; return { error: live.error }; }

      const rows = await StackStore.findAll();
      const liveNames = new Set(live.data.map(s => s.name));
      // Checked only for names that are safe to join into a path. Other names come from
      // standalone containers, which anpan-os never wrote a folder for.
      const onDisk = (id: string) =>
        STACK_NAME_RE.test(id) && existsSync(join(config.composeFolder, id));

      return { stacks: findMissingStacks(rows, liveNames, onDisk) };
    })

    /**
     * Forget a stack whose containers are gone: its row, and its update-check results.
     *
     * DELETE /stacks/:name would also do this, but it removes the stack's compose folder as
     * well. Forgetting leaves every file where it is. It refuses while Docker still has a
     * container for the stack, because that would just drop the metadata of a running app,
     * and the next stack listing would add a blank row back for it.
     */
    .post("/stacks/:name/forget", async ({ params, set }) => {
      if (!(await StackStore.findById(params.name))) {
        set.status = 404;
        return { error: `anpan-os has no record of a stack named "${params.name}"` };
      }

      const containers = await DockerClient.listProjectContainers(params.name);
      if (!containers.ok) { set.status = 502; return { error: containers.error }; }
      if (containers.data.length > 0) {
        set.status = 409;
        return { error: `Docker still has ${containers.data.length} container(s) for "${params.name}". Delete the stack instead.` };
      }

      await StackStore.delete(params.name);
      invalidateOriginCache(params.name);
      return { ok: true };
    })

    .patch(
      "/stacks/:name",
      async ({ params, body, set }) => {
        const { hostLinks, ...rest } = body;
        let patch: Parameters<typeof StackStore.updateMeta>[1] = rest;
        // Absent leaves the stored rows alone; null or [] clears them.
        if (hostLinks !== undefined) {
          const checked = checkHostLinks(hostLinks);
          if (!checked.ok) { set.status = 400; return { error: checked.error }; }
          patch = { ...rest, hostLinks: checked.value };
        }
        const updated = await StackStore.updateMeta(params.name, patch);
        if (!updated) { set.status = 404; return { error: "Stack not found in DB" }; }
        return StackStore.view(updated);
      },
      {
        body: t.Object({
          title:       t.Optional(t.Nullable(t.String())),
          icon:        t.Optional(t.Nullable(t.String())),
          tagline:     t.Optional(t.Nullable(t.String())),
          portMap:     t.Optional(t.Nullable(t.String())),
          scheme:      t.Optional(t.Nullable(t.String())),
          indexPath:   t.Optional(t.Nullable(t.String())),
          mainService: t.Optional(t.Nullable(t.String())),
          address:     t.Optional(t.Nullable(t.String())),
          hostLinks:   HOST_LINKS_BODY,
          note:        t.Optional(t.Nullable(t.String())),
          openMode:    t.Optional(t.Nullable(t.String())),
          orderNo:     t.Optional(t.Nullable(t.Number())),
          backupLive:  t.Optional(t.Boolean()),
        }),
      },
    )

    // Paths that are NOT system mounts and should be surfaced to the user before deletion
    /**
     * Bind-mounted host paths for a stack, each with a verdict on whether it may be
     * deleted and its size on disk.
     *
     * The verdict is computed here rather than in the browser so the same rules apply to
     * the delete call, which recomputes them and does not trust what the client sends.
     */
    .get("/stacks/:name/binds", async ({ params, set }) => {
      const verdicts = await judgeStackBindPaths(params.name);
      if (verdicts.length === 0) {
        const containers = await DockerClient.listProjectContainers(params.name);
        if (!containers.ok) { set.status = 502; return { error: containers.error }; }
      }

      // du is best-effort: a size is a courtesy, and an unreadable directory should still
      // be listed rather than dropped from the dialog.
      const withSizes = await Promise.all(verdicts.map(async (v) => {
        let bytes: number | null = null;
        try {
          const out = await Bun.$`du -sb ${v.path}`.quiet().nothrow();
          if (out.exitCode === 0) {
            const parsed = Number.parseInt(out.stdout.toString().split(/\s/)[0] ?? "", 10);
            bytes = Number.isFinite(parsed) ? parsed : null;
          }
        } catch { /* leave null */ }
        return { ...v, bytes };
      }));

      return {
        paths: withSizes.map(v => v.path),          // kept for existing callers
        binds: withSizes,
      };
    })

    /** GET /api/docker/disk-usage — reclaimable space by category. Read-only. */
    .get("/disk-usage", async ({ set }) => {
      const usage = await getDiskUsage();
      if (!usage) { set.status = 502; return { error: "Could not read Docker disk usage" }; }
      return usage;
    })

    /**
     * POST /api/docker/prune — reclaim one category.
     *
     * `confirm` is required and must name the same category. Docker's prune endpoints
     * accept a bare POST and act immediately — there is no dry run, and a stray request
     * carrying a `dangling:false` filter removes every unused image on the host. Requiring
     * the category twice means a prune cannot happen by reaching the URL, only by asking
     * for that specific thing.
     */
    .post("/prune", async ({ body, set }) => {
      if (body.confirm !== body.category) {
        set.status = 422;
        return { error: "confirm must repeat the category being pruned" };
      }
      const result = await prune(body.category as CleanupCategory);
      if (result.error) { set.status = 502; return { error: result.error }; }
      return result;
    }, {
      body: t.Object({
        category: t.Union([
          t.Literal("dangling-images"), t.Literal("unused-images"), t.Literal("build-cache"),
          t.Literal("stopped-containers"), t.Literal("unused-networks"), t.Literal("unused-volumes"),
        ]),
        confirm: t.String(),
      }),
    })

    /**
     * Destroy a stack: containers, named volumes, networks, DB row, compose directory.
     *
     * Bind-mounted host paths are deleted only when explicitly named in `deletePaths`, and
     * only when they pass the checks in lib/bind-paths. Nothing is removed by default:
     * a named volume can be recreated from a compose file, while a bind directory usually
     * holds the only copy of whatever is in it.
     */
    .delete("/stacks/:name", async ({ params, body, set }) => {
      // Held through the whole delete: a backup or restore claiming the stack halfway would
      // copy, or put back, files this is removing.
      const held = holdForAction(params.name);
      if (!held.ok) { set.status = 409; return { error: `"${held.job.title}" is working on this app: delete it when that has finished`, job: held.job }; }
      try {
        return await (async () => {
          const containers = await DockerClient.listProjectContainers(params.name);
          if (!containers.ok) { set.status = 502; return { error: containers.error }; }

          // Nothing matched. Previously this fell through the whole handler, removed nothing,
          // and answered 200 — so a delete that could not work was indistinguishable from one
          // that did. A stack with no containers is still legitimate when anpan-os holds
          // metadata for it (its containers may have been removed by hand, and the row should
          // go), so the row is what decides between "already gone" and "never existed".
          if (containers.data.length === 0 && !(await StackStore.findById(params.name))) {
            set.status = 404;
            return { error: `No stack or container named "${params.name}"` };
          }

          // Judge the bind paths before removing containers — inspecting them afterwards is
          // impossible, and the verdicts are needed both for the response and for step 5.
          const bindVerdicts = await judgeStackBindPaths(params.name);

          // Collect bind paths before removal so we can return them
          const SKIP = new Set(["/var/run/docker.sock", "/etc/localtime", "/etc/timezone", "/etc/hosts", "/etc/hostname"]);
          const hostPaths = new Set<string>();
          const inspected = await Promise.all(containers.data.map(c => DockerClient.inspectContainer(c.Id)));
          for (const r of inspected) {
            if (!r.ok) continue;
            for (const m of r.data.Mounts) {
              if (m.Type === "bind" && !SKIP.has(m.Source)) hostPaths.add(m.Source);
            }
          }

          // 1. Remove containers (force-stops running ones, removes anonymous volumes)
          await Promise.all(containers.data.map(c => DockerClient.removeContainer(c.Id)));

          // 2. Remove named volumes
          const vols = await DockerClient.listProjectVolumes(params.name);
          if (vols.ok && vols.data.Volumes) {
            await Promise.all(vols.data.Volumes.map(v => DockerClient.removeVolume(v.Name)));
          }

          // 3. Remove networks (the default compose bridge network)
          const nets = await DockerClient.listProjectNetworks(params.name);
          if (nets.ok) {
            await Promise.all(nets.data.map(n => DockerClient.removeNetwork(n.Id)));
          }

          // 4. Remove DB metadata row
          await StackStore.delete(params.name);
          invalidateOriginCache(params.name);

          // 5. Remove bind paths the caller explicitly asked for, re-judging every one.
          //    The request names paths; it does not authorise them. The list is recomputed
          //    from Docker because the client's copy may be minutes stale, and a path that
          //    has since become shared with another stack must not be deleted on the strength
          //    of an older verdict.
          const requested = new Set(body?.deletePaths ?? []);
          const deletedPaths: string[] = [];
          const refusedPaths: Array<{ path: string; reason: string }> = [];

          if (requested.size > 0) {
            for (const verdict of bindVerdicts) {
              if (!requested.has(verdict.path)) continue;
              if (!verdict.deletable) {
                refusedPaths.push({ path: verdict.path, reason: verdict.reason });
                continue;
              }

              // Re-judge immediately before removing. The first verdict was formed before the
              // containers were removed, and another stack can start mounting a path in the
              // interval — deleting on the strength of the older answer would take data that
              // is now in use.
              const fresh = await judgeBindPath(verdict.path, await otherStacksBindPaths(params.name));
              if (!fresh.deletable) {
                refusedPaths.push({ path: verdict.path, reason: fresh.reason });
                continue;
              }

              // Held while it is removed: a restore of another app holding the folder (it is
              // replacing it, or keeps its safety copy there) must not have it pulled away.
              const reserved = reservePaths(params.name, "delete", [fresh.canonical]);
              if (!reserved.ok) {
                const { stack, what } = reserved.conflict;
                refusedPaths.push({ path: verdict.path, reason: `in use by a ${what} of ${stack}` });
                continue;
              }
              // Judged once more now that it is held: a deploy of another stack could have
              // reserved, mounted and released it between the verdict above and the hold.
              // From here on no deploy can take it until the removal is done.
              const held = await judgeBindPath(verdict.path, await otherStacksBindPaths(params.name));
              if (!held.deletable || held.canonical !== fresh.canonical) {
                reserved.release();
                refusedPaths.push({ path: verdict.path, reason: held.deletable ? "it changed while being checked" : held.reason });
                continue;
              }
              try {
                // Delete the canonical target, not the path as written. Awaited rather than
                // synchronous: a large tree would otherwise block every other request and all
                // SSE traffic for the duration of the walk.
                await rm(fresh.canonical, { recursive: true, force: true });
                deletedPaths.push(verdict.path);
              } catch (err) {
                refusedPaths.push({
                  path: verdict.path,
                  reason: err instanceof Error ? err.message : String(err),
                });
              } finally {
                reserved.release();
              }
            }
            // A path asked for that is no longer a bind of this stack is refused by omission;
            // report it so the caller is not left believing it was removed.
            for (const p of requested) {
              if (!bindVerdicts.some(v => v.path === p)) {
                refusedPaths.push({ path: p, reason: "No longer a bind mount of this stack" });
              }
            }
          }

          // 6. Remove managed compose directory and install log (best-effort)
          const composeDir = join(config.composeFolder, params.name);
          if (composeDir.startsWith(config.composeFolder)) {
            try { await rm(composeDir, { recursive: true, force: true }); } catch { /* ignore */ }
          }
          try { await rm(join(envConfig.RUNTIME_CONFIG_DIR, "logs", `${params.name}.log`), { force: true }); } catch { /* ignore */ }

          return { ok: true, hostPaths: [...hostPaths].sort(), deletedPaths, refusedPaths };
        })();
      } finally {
        held.release();
      }
    }, {
      // Optional: a delete with no body removes the stack and leaves every host path,
      // which is the behaviour every existing caller expects.
      body: t.Optional(t.Object({
        deletePaths: t.Optional(t.Array(t.String())),
      })),
    })

    .get("/containers/:id", async ({ params, set }) => {
      const result = await DockerClient.inspectContainer(params.id);
      if (!result.ok) { set.status = 502; return { error: result.error }; }
      return result.data;
    })

    .post("/containers/:id/start", async ({ params, set }) => {
      const owner = await projectOf(params.id);
      if (!owner.ok) { set.status = 502; return { error: owner.error }; }
      const held = holdForAction(owner.project);
      if (!held.ok) { set.status = 409; return { error: `"${held.job.title}" is working on this app: start it when that has finished`, job: held.job }; }
      try {
        const result = await DockerClient.startContainer(params.id);
        if (!result.ok) { set.status = 502; return { error: result.error }; }
        return { ok: true };
      } finally {
        held.release();
      }
    })

    .post("/containers/:id/stop", async ({ params, set }) => {
      const result = await DockerClient.stopContainer(params.id);
      if (!result.ok) { set.status = 502; return { error: result.error }; }
      return { ok: true };
    })

    .post("/containers/:id/restart", async ({ params, set }) => {
      const owner = await projectOf(params.id);
      if (!owner.ok) { set.status = 502; return { error: owner.error }; }
      const held = holdForAction(owner.project);
      if (!held.ok) { set.status = 409; return { error: `"${held.job.title}" is working on this app: restart it when that has finished`, job: held.job }; }
      try {
        const result = await DockerClient.restartContainer(params.id);
        if (!result.ok) { set.status = 502; return { error: result.error }; }
        return { ok: true };
      } finally {
        held.release();
      }
    })

    .get(
      "/containers/:id/logs",
      async ({ params, query, set }) => {
        const tail = Number(query.tail) || 100;
        const result = await DockerClient.getLogs(params.id, tail);
        if (!result.ok) { set.status = 502; return { error: result.error }; }
        return { logs: result.data };
      },
      {
        query: t.Object({ tail: t.Optional(t.String()) }),
      },
    )

    .get("/info", async ({ set }) => {
      const result = await DockerClient.getInfo();
      if (!result.ok) { set.status = 502; return { error: result.error }; }
      return result.data;
    })

    /** Host-wide totals for the dashboard summary bar. */
    .get("/summary", async ({ set }) => {
      const result = await DockerClient.getSummary();
      if (!result.ok) { set.status = 502; return { error: result.error }; }
      return result.data;
    });
}
