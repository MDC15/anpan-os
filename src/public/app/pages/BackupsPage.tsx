import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, RotateCw, X } from "lucide-react";
import { TopBar } from "./home/TopBar";
import { Section } from "./account/Section";
import { PRIMARY_BUTTON, QUIET_BUTTON } from "./account/styles";
import { BackUpNowSection } from "./backups/BackUpNowSection";
import { BackupListSection } from "./backups/BackupListSection";
import type { BackupsListing } from "./backups/types";
import { JobView } from "../components/JobView";
import { api } from "../lib/api";
import { probeServer } from "../lib/power-flow";
import { reloadAfterRestart } from "../lib/service-restart";
import { useRouter } from "../router";
import { useJobsStore, readStartAnswer, type JobKind } from "../stores/jobsStore";
import { useStacksStore } from "../stores/stacksStore";
import { useToastStore } from "../stores/toastStore";

/** Jobs that read or write the backups folder; the server runs one at a time. */
const BACKUP_KINDS: ReadonlySet<JobKind> = new Set(["backup", "restore", "backup-import"]);

/**
 * The Backups page: take a backup, and restore, download, upload or delete backups.
 *
 * Backups, restores and imports run as server jobs, so leaving the page does not stop them;
 * the job shown here is the one running, whoever started it.
 */
export function BackupsPage({ onNavigate }: { onNavigate: (path: string) => void }) {
  const { path } = useRouter();
  const version = useStacksStore(s => s.version);
  const [listing, setListing] = useState<BackupsListing | null>(null);
  const [loadError, setLoadError] = useState("");
  const [shownJob, setShownJob] = useState<string | null>(null);
  const [restarting, setRestarting] = useState(false);
  // Stops the wait for a restart when the user leaves the page, so it cannot reload another.
  const pageAbort = useRef(new AbortController());
  useEffect(() => () => pageAbort.current.abort(), []);

  // The top bar's version and the app list come from the stacks store.
  useEffect(() => { useStacksStore.getState().initialize(); }, []);

  // Each load has a number; only the newest one's answer is shown. An older request that
  // answers late must not put back a list from before the latest change.
  const generation = useRef(0);
  const load = useCallback(async () => {
    const mine = ++generation.current;
    try {
      const { data, error } = await api.api.backups.get();
      if (mine !== generation.current) return;
      if (error) throw new Error((error.value as { error?: string } | null)?.error ?? "Could not list the backups");
      setListing(data as BackupsListing);
      setLoadError("");
    } catch (e) {
      if (mine === generation.current) setLoadError(e instanceof Error ? e.message : String(e));
    }
  }, []);
  useEffect(() => {
    void load();
    // Leaving the page: whatever is still on its way is not shown.
    return () => { generation.current++; };
  }, [load]);

  // The backup job running now, from any tab, else the last one shown until dismissed. A new
  // job replaces a finished one, so its end is what the list refreshes on.
  const runningId = useJobsStore(s => Object.values(s.jobs).find(j => j.status === "running" && BACKUP_KINDS.has(j.kind))?.id ?? null);
  useEffect(() => { if (runningId) setShownJob(runningId); }, [runningId]);
  const jobId = runningId ?? shownJob;
  const job = useJobsStore(s => (jobId ? s.jobs[jobId] : undefined));
  // A job ending changes the list: a backup added, an import unpacked, a restore staged.
  // jobId too: a job shown only once it had already finished (seen first in a snapshot
  // after a reconnect) never changes status here, and must still refresh the list.
  const status = job?.status;
  useEffect(() => { if (status && status !== "running") void load(); }, [status, jobId, load]);

  // An upload in progress counts too: its import would be refused behind a new backup.
  const [uploading, setUploading] = useState(false);
  const busy = runningId !== null || uploading;

  /** Start a job and show it; a refusal is a toast. */
  const startJob = async (request: Promise<{ data: unknown; error: unknown }>) => {
    const { data, error } = await request;
    const answer = readStartAnswer(data, error);
    if (answer.job) setShownJob(answer.job.id);
    if (answer.error) useToastStore.getState().push(answer.error, "error");
  };

  const applyRestore = async () => {
    setRestarting(true);
    // Which process this is, to know the new one by.
    const before = await probeServer(pageAbort.current.signal);
    if (pageAbort.current.signal.aborted) return;
    if (before === null) {
      setRestarting(false);
      useToastStore.getState().push("The server cannot be reached, so nothing was sent to it", "error");
      return;
    }
    let answer: Awaited<ReturnType<typeof api.api.backups["apply-restore"]["post"]>>;
    try {
      answer = await api.api.backups["apply-restore"].post();
    } catch (e) {
      // A request that fails outright (the body could not be read, say) must not leave the
      // button stuck on "Restarting…".
      setRestarting(false);
      useToastStore.getState().push(e instanceof Error ? e.message : "Could not restart", "error");
      return;
    }
    const { data, error } = answer;
    if (error) {
      setRestarting(false);
      useToastStore.getState().push((error.value as { error?: string } | null)?.error ?? "Could not restart", "error");
      return;
    }
    if (!(data as { requested?: boolean }).requested) {
      setRestarting(false);
      useToastStore.getState().push("Restart anpan-os yourself to apply the restore: it is not running as the installed service", "error");
      return;
    }
    const problem = await reloadAfterRestart(before, pageAbort.current.signal);
    // Reloading, or the user left the page: nothing more to say.
    if (problem === null) return;
    setRestarting(false);
    useToastStore.getState().push(`anpan-os did not restart: ${problem}`, "error");
  };

  return (
    // color-scheme: the native checkboxes and progress bar here are drawn for a dark page,
    // not as light boxes on it.
    <div className="flex flex-col h-screen bg-gray-950 text-white overflow-hidden [color-scheme:dark]">
      <TopBar version={version} onNavigate={onNavigate} currentPath={path} showUpdates={false} />
      <main className="flex-1 min-h-0 overflow-y-auto px-4 py-6 sm:px-6">
        <div className="space-y-5">
          <div>
            <h1 className="text-lg font-semibold text-white">Backups</h1>
            <p className="text-xs text-gray-500 mt-1 leading-relaxed max-w-prose">
              A backup holds anpan-os's settings and database, and each app's stack folder and its data under{" "}
              <code className="font-mono text-gray-400">{listing?.dataRoot ?? "the data root"}</code>. Folders an app mounts
              from elsewhere, such as a media library, and named Docker volumes are not included.
            </p>
          </div>

          {loadError && (
            <p role="alert" className="text-sm text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2">{loadError}</p>
          )}

          {listing?.restorePending && (
            <div role="status" className="flex items-center gap-3 flex-wrap rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3">
              <p className="flex-1 min-w-60 text-sm text-amber-200">
                A system restore is staged. Restart anpan-os to apply it; you will need to sign in again with the backup's password.
              </p>
              <button type="button" onClick={() => void applyRestore()} disabled={restarting || busy} className={PRIMARY_BUTTON}>
                {restarting ? <Loader2 size={12} className="animate-spin" /> : <RotateCw size={12} />}
                {restarting ? "Restarting…" : "Restart now"}
              </button>
            </div>
          )}

          {/*
            The page's width in columns: one on a phone; two from lg (Back up now | Backups),
            with the job's log on its own row above them; three from 2xl, the log in the
            third column, or Backups across two when there is no job. min-w-0 on each: a
            grid column otherwise grows to fit a long path instead of wrapping it.
          */}
          <div className="grid gap-5 items-start lg:grid-cols-2 2xl:grid-cols-3">
            {jobId && (
              <div className="min-w-0 lg:col-span-2 2xl:col-span-1 2xl:order-last">
                <Section
                  title={job?.title ?? "Working…"}
                  actions={job && job.status !== "running" && (
                    <button type="button" onClick={() => setShownJob(null)} aria-label="Dismiss" className={`${QUIET_BUTTON} px-1.5`}>
                      <X size={12} />
                    </button>
                  )}
                >
                  <JobView jobId={jobId} logHeight="h-56 2xl:h-[32rem]" />
                </Section>
              </div>
            )}

            <div className="min-w-0">
              <BackUpNowSection
                busy={busy}
                onStart={body => startJob(api.api.backups.post(body))}
              />
            </div>

            <div className={`min-w-0 ${jobId ? "" : "2xl:col-span-2"}`}>
              <BackupListSection
                folder={listing?.folder ?? "…"}
                backups={listing?.backups ?? null}
                busy={busy}
                onRestore={(id, body) => startJob(api.api.backups({ id }).restore.post(body))}
                onImport={upload => startJob(api.api.backups.import.post({ upload }))}
                onUploading={setUploading}
                onChanged={() => void load()}
              />
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
