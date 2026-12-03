import { useEffect, useId, useLayoutEffect, useRef } from "react";
import { CheckCircle, CircleAlert, Loader2, PowerOff, TriangleAlert } from "lucide-react";
import { usePowerStore } from "../stores/powerStore";
import { useSystemStore } from "../stores/systemStore";
import type { PowerAction, PowerStatus } from "../lib/power-flow";

const ICON = "shrink-0 mt-0.5";

/** One line of progress: an icon, what is happening, and what it means. */
function Step({ icon, title, children }: { icon: React.ReactNode; title: string; children?: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3">
      {icon}
      <div className="min-w-0">
        <p className="text-sm font-medium text-white">{title}</p>
        {children && <p className="text-xs text-gray-400 mt-1 wrap-anywhere">{children}</p>}
      </div>
    </div>
  );
}

const busy    = <Loader2 size={18} aria-hidden className={`animate-spin text-amber-400 ${ICON}`} />;
const done    = <CheckCircle size={18} aria-hidden className={`text-green-400 ${ICON}`} />;
const warning = <TriangleAlert size={18} aria-hidden className={`text-amber-400 ${ICON}`} />;

function titleOf(action: PowerAction, status: PowerStatus): string {
  if (status.phase === "error") return action === "shutdown" ? "Could not shut down" : "Could not restart";
  if (status.phase === "offline") return "You can close this tab";
  return action === "shutdown" ? "Shutting down" : "Restarting";
}

function Progress({ action, status }: { action: PowerAction; status: PowerStatus }) {
  const platform = useSystemStore(s => s.platform);
  switch (status.phase) {
    case "error":
      return (
        <Step icon={<CircleAlert size={18} aria-hidden className={`text-red-400 ${ICON}`} />} title="The request did not go through">
          {status.reason}
        </Step>
      );
    case "offline":
      return (
        <Step icon={<PowerOff size={18} aria-hidden className={`text-gray-400 ${ICON}`} />} title="The server can no longer be reached">
          The machine is off, or will be in a moment. Please close this tab.
        </Step>
      );
    case "stopping":
      return (
        <>
          <Step icon={busy} title={action === "shutdown" ? "Shutting down…" : "Restarting…"}>
            Waiting until the server can no longer be reached.
          </Step>
          {status.slow && !status.answered && (
            <Step icon={warning} title="The machine is still running">
              The connection dropped before the server answered, so the request may not have reached it. You can close this and try again.
            </Step>
          )}
          {status.slow && status.answered && (
            <Step icon={warning} title="The machine is still running">
              It accepted the command over a minute ago. A service may be slow to stop
              {platform === "linux"
                ? <>: <code className="font-mono text-gray-300">systemctl list-jobs</code> on the machine shows what it is waiting for.</>
                : "."}
            </Step>
          )}
        </>
      );
    case "waiting":
    case "reloading":
      return (
        <>
          <Step icon={done} title="The machine went down" />
          {status.phase === "reloading"
            ? <Step icon={done} title="The system is back online. Reloading…" />
            : <Step icon={busy} title="Waiting for the system to come back online…">This page reloads by itself when it does.</Step>}
          {status.phase === "waiting" && status.slow && (
            <Step icon={warning} title="This is taking longer than usual">
              Check that the machine is on and that its address has not changed.
            </Step>
          )}
        </>
      );
  }
}

/**
 * Follows a restart or shutdown of the machine (see lib/power-flow) and covers the page
 * while it lasts: nothing behind it works once the server is gone.
 *
 * A native modal <dialog>, unlike the app's Dialog: the page behind must be out of reach of
 * the keyboard too. It can be closed only when there is something to go back to, or when
 * the wait has gone on too long to be sure of.
 */
export function PowerDialog() {
  const current = usePowerStore(s => s.current);
  return current && <PowerModal action={current.action} status={current.status} />;
}

/** The dialog itself, mounted only while it is open. */
function PowerModal({ action, status }: { action: PowerAction; status: PowerStatus }) {
  const dismiss = usePowerStore(s => s.dismiss);
  const ref     = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  // In an effect, so the confirm dialog has given focus back to the Menu button first: that
  // is what showModal() remembers, and what gets focus when this closes.
  useEffect(() => { if (!ref.current?.open) ref.current?.showModal(); }, []);
  // Closed before React removes it, which a layout effect's cleanup on unmount is: removing
  // an open dialog does not give focus back.
  useLayoutEffect(() => {
    const dialog = ref.current;
    return () => dialog?.close();
  }, []);

  const closable = status.phase === "error" || ("slow" in status && status.slow);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      closedby={closable ? "closerequest" : "none"}
      // Where closedby is not supported, Escape still asks to close.
      onCancel={e => { e.preventDefault(); if (closable) dismiss(); }}
      // A second Escape may close it without asking; put it back unless it may be closed.
      onClose={() => {
        if (!usePowerStore.getState().current) return;
        if (closable) dismiss();
        else ref.current?.showModal();
      }}
      className="m-auto w-[calc(100%-2rem)] max-w-lg max-h-[90dvh] bg-gray-900 border border-gray-700 rounded-xl shadow-2xl overscroll-contain backdrop:bg-black/60 backdrop:backdrop-blur-sm backdrop:overflow-hidden backdrop:overscroll-contain"
    >
      <h1 id={titleId} className="px-5 py-4 border-b border-gray-800 text-base font-semibold text-white">
        {titleOf(action, status)}
      </h1>
      <div role="status" className="px-5 py-4 space-y-3">
        <Progress action={action} status={status} />
      </div>
      {closable && (
        <div className="px-5 py-4 border-t border-gray-800 flex justify-end">
          <button
            type="button"
            onClick={dismiss}
            className="px-4 py-2 rounded-lg text-sm text-gray-300 hover:text-white hover:bg-gray-800 transition-colors"
          >
            Close
          </button>
        </div>
      )}
    </dialog>
  );
}
