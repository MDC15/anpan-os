import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Dialog } from "../../components/Dialog";
import { useFileStore, wrapCancelledMessage } from "../../stores/fileStore";
import { useToastStore } from "../../stores/toastStore";
import { renameFolderNames } from "./batch-rename";
import { itemCount } from "./helpers";
import { folderNameProblem, suggestFolderName } from "./wrap-folder";
import type { FileEntry } from "./types";

const INPUT = "w-full min-w-0 bg-gray-800 border border-gray-700 rounded-lg px-3 py-1.5 text-sm text-white outline-none focus:border-blue-500 transition-colors aria-invalid:border-red-500/70 font-mono";
const CANCEL = "px-4 py-2 rounded-lg text-sm text-gray-400 hover:text-white transition-colors min-h-11 sm:min-h-0";
const CREATE = "px-4 py-2 rounded-lg text-sm font-semibold bg-amber-500 hover:bg-amber-400 text-black transition-colors disabled:opacity-40 disabled:cursor-not-allowed min-h-11 sm:min-h-0";

/**
 * "Wrap in new folder…" for whatever `wrapTargets` in the store holds. Mounted per opening, so
 * nothing of a previous one carries over; it closes if the page moves to another folder, whose
 * names say nothing about the one the entries are in.
 */
export function WrapFolderDialogs() {
  const targets = useFileStore(s => s.wrapTargets);
  const entries = useFileStore(s => s.entries);
  const currentPath = useFileStore(s => s.currentPath);
  const setWrapTargets = useFileStore(s => s.setWrapTargets);
  const folderNames = useMemo(() => renameFolderNames(targets, currentPath, entries), [targets, currentPath, entries]);

  useEffect(() => { if (targets.length > 0 && folderNames === null) setWrapTargets([]); }, [targets, folderNames, setWrapTargets]);

  if (targets.length === 0 || folderNames === null) return null;
  return <WrapFolderDialog key={targets.map(t => t.path).join("\n")} entries={targets} folderNames={folderNames} onClose={() => setWrapTargets([])} />;
}

/**
 * Name the new folder: a suggestion from the entries' names (see suggestFolderName), all of
 * it selected so typing replaces it, what is wrong with a name shown as it is typed, Enter or
 * Create to make it. A refusal from the server is shown here and the dialog stays open. Once
 * the folder is made the dialog closes and the move runs in the progress dialog.
 */
export function WrapFolderDialog({ entries, folderNames, onClose }: { entries: FileEntry[]; folderNames: readonly string[]; onClose: () => void }) {
  const wrapInFolder = useFileStore(s => s.wrapInFolder);
  const [name, setName] = useState(() => suggestFolderName(entries, folderNames));
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const stillOpen = useRef(true);
  useEffect(() => { stillOpen.current = true; return () => { stillOpen.current = false; }; }, []);
  const formId = useId();
  const problemId = useId();

  const problem = folderNameProblem(name, folderNames);

  useEffect(() => { inputRef.current?.focus(); inputRef.current?.select(); }, []);

  const create = async () => {
    if (problem || busy) return;
    setBusy(true);
    setServerError(null);
    // Asked once the folder is made: a dialog dismissed meanwhile moves nothing into it.
    const failure = await wrapInFolder(entries, name, () => !stillOpen.current);
    if (!stillOpen.current) {
      // Closed while it ran: what happened is still said, but nothing open now is touched.
      if (failure) useToastStore.getState().push(failure, failure === wrapCancelledMessage(name) ? "info" : "error");
      return;
    }
    setBusy(false);
    if (failure) setServerError(failure);
    else onClose();
  };

  return (
    <Dialog
      open
      title={entries.length === 1 ? `Wrap “${entries[0]!.name}” in a new folder` : `Wrap ${itemCount(entries.length)} in a new folder`}
      onClose={onClose}
      disableBackdropClose
      notification={serverError && <p role="alert" className="text-sm text-red-400 break-words">{serverError}</p>}
      footer={
        <>
          <button type="button" onClick={onClose} className={CANCEL}>Cancel</button>
          <button type="submit" form={formId} disabled={!!problem || busy} className={CREATE}>
            {busy ? "Creating…" : "Create"}
          </button>
        </>
      }
    >
      <form id={formId} onSubmit={(e) => { e.preventDefault(); void create(); }} noValidate>
        <label htmlFor={`${formId}-name`} className="block text-xs text-gray-400 mb-1">New folder name</label>
        <input
          id={`${formId}-name`}
          ref={inputRef}
          value={name}
          onChange={(e) => { setName(e.target.value); setServerError(null); }}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          enterKeyHint="done"
          aria-invalid={problem ? true : undefined}
          aria-describedby={problemId}
          className={INPUT}
        />
        <p id={problemId} aria-live="polite" className="mt-1.5 min-h-4 text-xs text-red-400">{problem ?? ""}</p>
        <p className="text-xs text-gray-500">
          {entries.length === 1 ? "It is moved into the new folder." : `The ${itemCount(entries.length)} are moved into the new folder.`}
        </p>
      </form>
    </Dialog>
  );
}
