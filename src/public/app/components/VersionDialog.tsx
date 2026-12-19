import { useState, useEffect, useRef } from "react";
import { CheckCircle, Download, AlertCircle } from "lucide-react";
import { Dialog } from "./Dialog";
import { api } from "../lib/api";
import { reloadAfterRestart } from "../lib/service-restart";
import { describeProgress, followUpdate, worthFollowing, type UpdateStatus } from "../lib/follow-update";

interface UpdateCheckResult {
  currentVersion: string;
  latestVersion?: string;
  updateAvailable: boolean;
  releaseNotes?: string;
  downloadUrl?: string;
  sha256Url?: string;
  error?: string;
}

/**
 * Shows current version, GitHub release notes, and an update check with one-click install.
 */
export function VersionDialog({ open, onClose, version }: {
  open: boolean;
  onClose: () => void;
  version: string;
}) {
  const [checking, setChecking]     = useState(false);
  const [result,   setResult]       = useState<UpdateCheckResult | null>(null);
  const [updating, setUpdating]     = useState(false);
  const [updateError, setUpdateError] = useState("");
  const [restarting, setRestarting] = useState(false);
  /** The update being followed, for its progress. */
  const [progress, setProgress]     = useState<UpdateStatus | null>(null);

  // Set while an update is followed. Stops that when the dialog's page is left, so it cannot
  // reload another.
  const abort = useRef<AbortController | null>(null);
  // Cleared when the dialog's page is left, so an answer arriving after that starts nothing.
  const mounted = useRef(true);
  // Counts openings and closings: only the latest opening's answer may start following.
  const opening = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; abort.current?.abort(); };
  }, []);

  useEffect(() => {
    // An answer still on its way from an earlier opening is stale from here on.
    const mine = ++opening.current;
    // Closed during an update and opened again: still showing that update.
    if (!open || abort.current) return;
    setResult(null);
    setUpdateError("");
    setRestarting(false);
    setUpdating(false);
    setChecking(true);
    void api.api.system["update-check"].get()
      .then(({ data, error }) => {
        if (error) {
          const msg = (error as { value?: { error?: string } }).value?.error ?? "Request failed";
          setResult({ updateAvailable: false, currentVersion: version, error: msg });
        } else if (data) {
          setResult(data as UpdateCheckResult);
        }
      })
      .catch((e: unknown) => {
        setResult({ updateAvailable: false, currentVersion: version, error: String(e) });
      })
      .finally(() => setChecking(false));

    // An update already under way, started before a reload or in another tab: follow it.
    void api.api.system["update-status"].get()
      .then(({ data }) => {
        if (!mounted.current || mine !== opening.current || !worthFollowing(data) || abort.current) return;
        setUpdating(true);
        void follow(data, (abort.current = new AbortController()));
      })
      .catch(() => { /* nothing to follow */ });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per opening: `follow` is new each render
  }, [open]);

  /** Show a failure of the update followed with `controller`, unless that was stopped. */
  const failWith = (controller: AbortController, message: string) => {
    if (controller.signal.aborted) return;
    abort.current = null;
    setUpdateError(message);
    setUpdating(false);
    setRestarting(false);
  };

  /** Follow the update whose status is `first` to its end: a reload, or why there is none. */
  const follow = async (first: UpdateStatus, controller: AbortController) => {
    try {
      const outcome = await followUpdate(first, status => {
        setProgress(status);
        if (status.phase === "restarting") setRestarting(true);
      }, controller.signal);
      if (outcome === null) return;
      if (outcome.kind === "failed") return failWith(controller, outcome.error);
      if (outcome.kind === "installed") {
        return failWith(controller, "The new version is installed. Restart anpan-os yourself to run it.");
      }
      setRestarting(true);
      const problem = await reloadAfterRestart(outcome.before, controller.signal);
      if (problem !== null) failWith(controller, `The new version is installed, but anpan-os did not restart: ${problem}`);
    } catch (e: unknown) {
      failWith(controller, e instanceof Error ? e.message : String(e));
    }
  };

  const handleUpdate = async () => {
    setUpdateError("");
    setProgress(null);
    setUpdating(true);
    const controller = abort.current = new AbortController();
    try {
      // Answered once the update has started; the download goes on after it.
      const { data, error } = await api.api.system.update.post();
      if (error) return failWith(controller, (error as { value?: { error?: string } }).value?.error ?? "Update failed");
      if (controller.signal.aborted) return;
      if (!("phase" in data)) return failWith(controller, data.error);
      await follow(data, controller);
    } catch (e: unknown) {
      failWith(controller, e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <Dialog open={open} title="Version & Updates" onClose={restarting ? () => {} : onClose} disableBackdropClose={restarting} size="md">
      {/* Current version */}
      <div className="mb-5 text-center py-2">
        <p className="text-gray-500 text-xs uppercase tracking-wide mb-1">Current version</p>
        <p className="text-3xl font-bold font-mono text-amber-400">v{version}</p>
      </div>

      {/* Update check */}
      <div className="mb-4 p-3 bg-gray-900 rounded-xl border border-gray-800">
        {checking && (
          <div className="flex items-center gap-2 text-gray-400 text-sm">
            <span className="w-4 h-4 border-2 border-gray-500 border-t-transparent rounded-full animate-spin shrink-0" />
            Checking for updates…
          </div>
        )}

        {!checking && result && !result.error && !result.updateAvailable && (
          <div className="flex items-center gap-2 text-green-400 text-sm">
            <CheckCircle size={15} className="shrink-0" />
            You&apos;re up to date
          </div>
        )}

        {!checking && result?.error && (
          <div className="flex items-start gap-2 text-red-400 text-sm">
            <AlertCircle size={15} className="shrink-0 mt-0.5" />
            <span>Failed to check for updates: {result.error}</span>
          </div>
        )}

        {!checking && result?.updateAvailable && (
          <div>
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-white">Update available</p>
                <p className="text-xs text-gray-400">v{result.latestVersion} is ready to install</p>
              </div>
              {!restarting && (
                <button
                  onClick={() => void handleUpdate()}
                  disabled={updating}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-lg transition-colors disabled:opacity-50 shrink-0"
                >
                  {updating
                    ? <span className="w-3 h-3 border-2 border-white border-t-transparent rounded-full animate-spin" />
                    : <Download size={12} />}
                  {updating ? "Updating…" : "Update now"}
                </button>
              )}
            </div>
          </div>
        )}

        {/* What the update is doing. Outside the release check's answer: a page that picked up
            an update under way shows it even when that check failed, rate-limited by GitHub. */}
        {(updating || restarting || updateError) && (
          <div className="mt-2 space-y-2">
            {updating && !restarting && progress && (
              <div className="space-y-1">
                <progress
                  aria-label={`Downloading v${progress.version ?? result?.latestVersion ?? ""}`}
                  value={progress.phase !== "downloading" ? 1 : progress.total ? progress.received / progress.total : undefined}
                  className="block w-full h-1.5 overflow-hidden rounded-full appearance-none bg-gray-800 [&::-webkit-progress-bar]:bg-gray-800 [&::-webkit-progress-value]:bg-blue-500 [&::-moz-progress-bar]:bg-blue-500"
                />
                <p className="text-xs text-gray-400 tabular-nums">
                  {progress.phase !== "downloading"
                    ? "Downloaded and verified — installing…"
                    : progress.received === 0
                      ? "Starting the download…"
                      : `Downloading ${describeProgress(progress.received, progress.total)}`}
                </p>
              </div>
            )}
            {restarting && (
              <div className="flex items-center gap-2 text-amber-400 text-xs">
                <span className="w-3 h-3 border-2 border-amber-400 border-t-transparent rounded-full animate-spin shrink-0" />
                Restarting service — reconnecting…
              </div>
            )}
            {updateError && (
              <p role="alert" className="text-xs text-red-400 wrap-anywhere">{updateError}</p>
            )}
          </div>
        )}
      </div>

      {/* Release notes */}
      {result?.releaseNotes && (
        <div>
          <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">Release notes</p>
          <pre className="text-xs text-gray-300 whitespace-pre-wrap bg-gray-900 border border-gray-800 rounded-xl p-3 max-h-64 overflow-y-auto font-mono leading-relaxed">
            {result.releaseNotes}
          </pre>
        </div>
      )}
    </Dialog>
  );
}
