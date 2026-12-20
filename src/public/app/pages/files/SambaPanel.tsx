import { useEffect, useId } from "react";
import { Network } from "lucide-react";
import { useFileStore } from "../../stores/fileStore";
import { useSystemStore } from "../../stores/systemStore";
import { SambaStatusBadge } from "./SambaStatusBadge";
import { sambaStatus } from "./samba-status";

/**
 * The side panel's way into the Samba dialog, showing whether Samba is running on the
 * machine and whether the folder shown is one of its shares.
 */
export function SambaPanel({ currentPath, onOpen }: { currentPath: string; onOpen: () => void }) {
  const backend         = useFileStore(s => s.sambaBackend);
  const failed          = useFileStore(s => s.sambaStatusFailed);
  const shares          = useFileStore(s => s.shares);
  const checkSambaSetup = useFileStore(s => s.checkSambaSetup);
  const isRoot          = useSystemStore(s => s.isRoot);
  const loaded          = useSystemStore(s => s.loaded);
  const headingId = useId();
  const hintId    = useId();

  // Samba can be started or stopped outside anpan-os: asked again each time the panel opens.
  useEffect(() => { void checkSambaSetup(); }, [checkSambaSetup]);

  const status = sambaStatus(backend, failed);
  const blocked = loaded && !isRoot ? "Managing shares requires root."
    // From the last answer, not the badge: a later failed check does not install Samba.
    : backend?.provider === null ? "Samba is not installed — see System Doctor."
    : null;
  const shared = shares.find(s => s.path === currentPath);
  const hint = blocked ?? (shared ? `This folder is shared as “${shared.name}”.` : null);

  return (
    <section aria-labelledby={headingId} className="bg-gray-900 border border-gray-800 rounded-xl p-4 space-y-2">
      <h3 id={headingId} className="text-[10px] font-semibold text-gray-600 uppercase tracking-widest">Sharing</h3>
      <button
        type="button"
        data-samba-open
        onClick={onOpen}
        disabled={!loaded || blocked !== null}
        title={blocked ?? "Manage Samba shares"}
        aria-haspopup="dialog"
        aria-describedby={hint ? hintId : undefined}
        className="w-full flex items-center gap-2 px-2.5 py-2 rounded-lg border border-gray-800 text-xs font-medium text-gray-300 hover:text-white hover:bg-gray-800 transition-colors disabled:opacity-60 disabled:cursor-not-allowed disabled:hover:bg-transparent pointer-coarse:min-h-11"
      >
        <Network size={13} aria-hidden="true" className="shrink-0" />
        <span className="flex-1 min-w-0 truncate text-left">Samba</span>
        <SambaStatusBadge status={status} />
      </button>
      {hint && <p id={hintId} className="text-[11px] text-gray-500 break-words">{hint}</p>}
    </section>
  );
}
