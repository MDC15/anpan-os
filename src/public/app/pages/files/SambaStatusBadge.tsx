import { CircleAlert, CircleCheck, CircleDashed, CircleHelp, CircleSlash, CircleX } from "lucide-react";
import { SAMBA_STATUS_LABEL, type SambaStatus } from "./samba-status";

/** A shape and a word per state, so none is told by its colour alone. */
const LOOK: Record<SambaStatus, { icon: typeof CircleCheck; classes: string }> = {
  "checking":      { icon: CircleDashed, classes: "text-gray-400 border-gray-600/40" },
  "unknown":       { icon: CircleHelp,   classes: "text-gray-400 border-gray-600/40" },
  "not-installed": { icon: CircleSlash,  classes: "text-gray-400 border-gray-600/40" },
  "not-setup":     { icon: CircleAlert,  classes: "text-amber-400 border-amber-500/30" },
  "stopped":       { icon: CircleX,      classes: "text-red-400 border-red-500/30" },
  "running":       { icon: CircleCheck,  classes: "text-green-400 border-green-500/30" },
};

export function SambaStatusBadge({ status }: { status: SambaStatus }) {
  const { icon: Icon, classes } = LOOK[status];
  return (
    <span data-samba-status={status}
      className={`inline-flex items-center gap-1 text-[10px] font-medium border rounded-full px-1.5 py-0.5 shrink-0 ${classes}`}>
      <Icon size={11} aria-hidden="true" />
      {SAMBA_STATUS_LABEL[status]}
    </span>
  );
}
