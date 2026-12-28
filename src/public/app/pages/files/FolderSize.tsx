import { useState } from "react";
import { FolderSearch, RefreshCw } from "lucide-react";
import { useFileStore } from "../../stores/fileStore";

/**
 * A folder's size, worked out on request (a walk through it with du), with a way to work it
 * out again: the folder may have changed since. Used by the side panel and the Info dialog.
 */
export function FolderSize({ path }: { path: string }) {
  const size = useFileStore(s => s.folderSizes[path]);
  const calculateFolderSize = useFileStore(s => s.calculateFolderSize);
  const [calculating, setCalculating] = useState(false);
  /** The last try failed: a size still shown is from an earlier one. */
  const [failed, setFailed] = useState(false);

  const calculate = async () => {
    setCalculating(true);
    try { setFailed(!(await calculateFolderSize(path))); } finally { setCalculating(false); }
  };

  return (
    <span className="inline-flex items-center gap-1.5 flex-wrap justify-end">
      {size !== undefined && <span>{size}</span>}
      {failed && (
        <span role="status" className="font-sans text-red-400">
          {size === undefined ? "Could not work it out" : "(earlier result: working it out again failed)"}
        </span>
      )}
      <button
        type="button"
        onClick={() => void calculate()}
        disabled={calculating}
        title={size === undefined ? "Work out the folder's size" : "Work it out again: the folder may have changed"}
        className="inline-flex items-center gap-1 font-sans text-blue-400 hover:text-blue-300 disabled:opacity-50 transition-colors pointer-coarse:min-h-11"
      >
        {size === undefined ? <FolderSearch size={11} aria-hidden="true" /> : <RefreshCw size={11} aria-hidden="true" className={calculating ? "animate-spin" : ""} />}
        {calculating ? "Calculating…" : size === undefined ? "Calculate" : "Recalculate"}
      </button>
    </span>
  );
}
