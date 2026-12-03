import { useState, useEffect, useRef } from "react";
import { CheckCircle, Download, AlertCircle } from "lucide-react";
import { Dialog } from "./Dialog";
import { api } from "../lib/api";
import { probeServer } from "../lib/power-flow";
import { reloadAfterRestart } from "../lib/service-restart";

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

  useEffect(() => {
    if (!open) return;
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
  }, [open]);

  // Stops the wait for the restart when the dialog's page is left, so it cannot reload another.
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  const handleUpdate = async () => {
    setUpdateError("");
    setUpdating(true);
    const controller = abort.current = new AbortController();
    const fail = (message: string) => {
      if (controller.signal.aborted) return;
      setUpdateError(message);
      setUpdating(false);
      setRestarting(false);
    };
    try {
      // Which process this is, to know the new one by.
      const before = await probeServer(controller.signal);
      if (before === null) return fail("The server cannot be reached, so nothing was sent to it.");

      const { data, error } = await api.api.system.update.post();
      if (error) return fail((error as { value?: { error?: string } }).value?.error ?? "Update failed");
      if (controller.signal.aborted) return;
      if (data && "restarted" in data && data.restarted === false) {
        return fail("The new version is installed. Restart anpan-os yourself to run it.");
      }

      setRestarting(true);
      const problem = await reloadAfterRestart(before, controller.signal);
      if (problem !== null) fail(`The new version is installed, but anpan-os did not restart: ${problem}`);
    } catch (e: unknown) {
      fail(e instanceof Error ? e.message : String(e));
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
          <div className="space-y-2">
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
                  {updating ? "Installing…" : "Update now"}
                </button>
              )}
            </div>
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
