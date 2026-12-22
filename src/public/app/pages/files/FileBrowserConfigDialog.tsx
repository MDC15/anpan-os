import { useState, useEffect, useId } from "react";
import { FolderOpen } from "lucide-react";
import { Dialog }        from "../../components/Dialog";
import { useFileStore }  from "../../stores/fileStore";

interface Props {
  open:    boolean;
  onClose: () => void;
}

/**
 * Dialog for configuring the file browser: the start path (also where Home goes) and the
 * persist-last-path toggle. Bookmarks are managed in the side panel.
 */
export function FileBrowserConfigDialog({ open, onClose }: Props) {
  const { fileBrowserConfig, saveFileBrowserConfig, currentPath, homePath } = useFileStore();
  const startPathId = useId();
  const startHintId = useId();
  const persistId   = useId();

  const [startPath,       setStartPath]       = useState(fileBrowserConfig.startPath);
  /** Whether the field holds text typed now, which is trimmed; a loaded value, or one "Use current" filled, is a folder's exact name. */
  const [typed,           setTyped]           = useState(false);
  const [persistLastPath, setPersistLastPath] = useState(fileBrowserConfig.persistLastPath);

  // Sync local state whenever dialog opens or config changes
  useEffect(() => {
    if (open) {
      setStartPath(fileBrowserConfig.startPath);
      setTyped(false);
      setPersistLastPath(fileBrowserConfig.persistLastPath);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  function handleSave() {
    // Bookmarks are left out: they are saved as they change, from the side panel.
    // Typed text is trimmed; a saved value left as it was, or filled by "Use current", is a
    // folder's exact name, which may end in a space, and saving only the other setting must
    // not change it.
    void saveFileBrowserConfig({ startPath: typed ? startPath.trim() : startPath, persistLastPath });
    onClose();
  }

  const footer = (
    <div className="flex gap-2">
      <button
        onClick={onClose}
        className="px-4 py-2 rounded-lg text-sm text-gray-300 hover:text-white hover:bg-gray-800 transition-colors"
      >
        Cancel
      </button>
      <button
        onClick={handleSave}
        className="px-4 py-2 rounded-lg text-sm font-medium bg-blue-600 hover:bg-blue-700 text-white transition-colors"
      >
        Save
      </button>
    </div>
  );

  return (
    <Dialog open={open} title="File Browser Settings" onClose={onClose} disableBackdropClose footer={footer} size="md">
      <div className="space-y-6">

        {/* ── Section 1: Start Path ──────────────────────────────────── */}
        <div className="space-y-2">
          <label htmlFor={startPathId} className="block text-sm font-medium text-gray-200">
            Start / Home path
          </label>
          <p id={startHintId} className="text-xs text-gray-500">
            Files opens here, and the Home button returns here. Leave empty to use your home folder ({homePath}).
          </p>
          <div className="flex gap-2">
            <input
              id={startPathId}
              aria-describedby={startHintId}
              value={startPath}
              onChange={(e) => { setStartPath(e.target.value); setTyped(true); }}
              placeholder={homePath}
              spellCheck={false}
              className="flex-1 bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm font-mono text-white outline-none focus:border-blue-500 transition-colors placeholder-gray-600"
            />
            <button
              onClick={() => { setStartPath(currentPath); setTyped(false); }}
              title="Use current path"
              className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-gray-700 hover:bg-gray-600 text-gray-300 hover:text-white transition-colors shrink-0"
            >
              <FolderOpen size={13} />
              Use current
            </button>
          </div>
        </div>

        {/* ── Section 2: Persist Last Path ──────────────────────────── */}
        <div className="flex items-center justify-between gap-4">
          <div>
            <p id={persistId} className="text-sm font-medium text-gray-200">Remember last visited path</p>
            <p className="text-xs text-gray-500 mt-0.5">Automatically resume where you left off on next visit</p>
          </div>
          <button
            onClick={() => setPersistLastPath(v => !v)}
            role="switch"
            aria-checked={persistLastPath}
            aria-labelledby={persistId}
            className={`relative inline-flex w-11 h-6 shrink-0 rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
              persistLastPath ? "bg-blue-600" : "bg-switch-off"
            }`}
          >
            <span
              className={`inline-block w-4 h-4 rounded-full bg-white shadow transition-transform mt-1 ${
                persistLastPath ? "translate-x-6" : "translate-x-1"
              }`}
            />
          </button>
        </div>

      </div>
    </Dialog>
  );
}
