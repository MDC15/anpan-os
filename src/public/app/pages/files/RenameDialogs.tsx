import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Dialog } from "../../components/Dialog";
import { useFileStore } from "../../stores/fileStore";
import { useToastStore } from "../../stores/toastStore";
import {
  NO_RULES, PREVIEW_COLUMN_MAX, PREVIEW_COLUMN_MIN, clampColumnWidth, initialColumnWidth,
  initialSelection, previewBatchRename, renameFolderNames, renameProblem,
  type BatchRenameRules, type CaseRule, type ExtensionRule, type PreviewRow,
} from "./batch-rename";
import { itemCount } from "./helpers";
import type { FileEntry } from "./types";
import type { BatchRenameFailure } from "../../stores/fileStore";
import type { BatchItemResult } from "../../../../lib/rename-batch";

const INPUT = "w-full min-w-0 bg-gray-800 border border-gray-700 rounded-lg px-3 py-1.5 text-sm text-white outline-none focus:border-blue-500 transition-colors aria-invalid:border-red-500/70";
const LABEL = "block text-xs text-gray-400 mb-1";
const CHECK = "flex items-center gap-2 text-xs text-gray-300 pointer-coarse:min-h-11 cursor-pointer";
const CANCEL = "px-4 py-2 rounded-lg text-sm text-gray-400 hover:text-white transition-colors min-h-11 sm:min-h-0";
const SAVE = "px-4 py-2 rounded-lg text-sm font-semibold bg-amber-500 hover:bg-amber-400 text-black transition-colors disabled:opacity-40 disabled:cursor-not-allowed min-h-11 sm:min-h-0";

/**
 * Whether the dialog that called it is still open: false once it has closed. A save that
 * answers after its dialog was cancelled (and perhaps another opened) must not close or
 * change what is open now.
 */
function useStillOpen(): React.RefObject<boolean> {
  const open = useRef(true);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);
  return open;
}

/**
 * The rename dialogs, for whatever `renameTargets` in the store holds: one entry opens
 * {@link RenameDialog}, several {@link BatchRenameDialog}. Each opening mounts afresh, so
 * nothing typed for one carries over to the next.
 */
export function RenameDialogs() {
  const targets = useFileStore(s => s.renameTargets);
  const entries = useFileStore(s => s.entries);
  const currentPath = useFileStore(s => s.currentPath);
  const setRenameTargets = useFileStore(s => s.setRenameTargets);
  // Every name in the targets' folder, dotfiles included (a hidden file still takes its
  // name); null once the page shows another folder.
  const folderNames = useMemo(() => renameFolderNames(targets, currentPath, entries), [targets, currentPath, entries]);
  const close = () => setRenameTargets([]);
  const key = targets.map(t => t.path).join("\n");

  // The page moved to another folder: the names to check against are gone, so the dialog goes.
  useEffect(() => { if (targets.length > 0 && folderNames === null) setRenameTargets([]); }, [targets, folderNames, setRenameTargets]);

  if (folderNames === null) return null;
  if (targets.length === 1) return <RenameDialog key={key} entry={targets[0]!} folderNames={folderNames} onClose={close} />;
  if (targets.length > 1) return <BatchRenameDialog key={key} entries={targets} folderNames={folderNames} onClose={close} />;
  return null;
}

/**
 * Rename one entry: the name with the part before its extension selected, what is wrong with
 * it shown as it is typed, Enter or Save to rename. A refusal from the server is shown here
 * and the dialog stays open, so the name can be corrected.
 */
export function RenameDialog({ entry, folderNames, onClose }: { entry: FileEntry; folderNames: readonly string[]; onClose: () => void }) {
  const renameEntry = useFileStore(s => s.renameEntry);
  const [name, setName] = useState(entry.name);
  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const stillOpen = useStillOpen();
  const formId = useId();
  const problemId = useId();

  const problem = renameProblem(entry, name, folderNames);

  // Focused with the name before the extension selected, as Explorer and Finder open it.
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.setSelectionRange(...initialSelection(entry.name, entry.isDir));
  }, [entry]);

  const save = async () => {
    if (problem || saving) return;
    if (name === entry.name) { onClose(); return; }
    setSaving(true);
    setServerError(null);
    const failure = await renameEntry(entry, name);
    if (!stillOpen.current) {
      // Closed while it ran: a refusal is still said, but nothing open now is touched.
      if (failure) useToastStore.getState().push(failure, "error");
      return;
    }
    setSaving(false);
    if (failure) setServerError(failure);
    else onClose();
  };

  return (
    <Dialog
      open
      title={entry.isDir ? "Rename folder" : "Rename file"}
      onClose={onClose}
      disableBackdropClose
      notification={serverError && <p role="alert" className="text-sm text-red-400 break-words">{serverError}</p>}
      footer={
        <>
          <button type="button" onClick={onClose} className={CANCEL}>Cancel</button>
          <button type="submit" form={formId} disabled={!!problem || saving} className={SAVE}>
            {saving ? "Saving…" : "Save"}
          </button>
        </>
      }
    >
      <form id={formId} onSubmit={(e) => { e.preventDefault(); void save(); }} noValidate>
        <label htmlFor={`${formId}-name`} className={LABEL}>New name</label>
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
          className={`${INPUT} font-mono`}
        />
        {/* Always there, so a screen reader hears each new problem as it appears. */}
        <p id={problemId} aria-live="polite" className="mt-1.5 min-h-4 text-xs text-red-400">{problem ?? ""}</p>
      </form>
    </Dialog>
  );
}

/** The labels of the case rule, as the select shows them. */
const CASE_LABELS: Record<CaseRule, string> = { unchanged: "Unchanged", lower: "lower case", upper: "UPPER CASE", title: "Title Case" };
const EXTENSION_LABELS: Record<ExtensionRule, string> = { keep: "Keep", change: "Change to…", lower: "Lower-case" };

/** Rows from the 40th on are laid out only once scrolled near, for batches of thousands. */
const DEFER_FROM = 40;

/**
 * Rename several entries at once with rules that combine: find and replace, a prefix and a
 * suffix, numbering, letter case and the extension. The preview shows each old name and its
 * new one as the rules are edited, marking those that cannot be used and why; Save stays off
 * while any is marked, and entries whose name does not change are left alone.
 */
export function BatchRenameDialog({ entries, folderNames, onClose }: { entries: FileEntry[]; folderNames: readonly string[]; onClose: () => void }) {
  const renameEntries = useFileStore(s => s.renameEntries);
  const [rules, setRules] = useState<BatchRenameRules>(NO_RULES);
  const stillOpen = useStillOpen();
  const [saving, setSaving] = useState(false);
  /** How the last save ended, when it did not rename everything. */
  const [failure, setFailure] = useState<BatchRenameFailure | null>(null);
  /**
   * Some entries may have stayed renamed (or no answer came), so the entries and the preview
   * no longer describe the folder: saving again is off until the entries are picked anew.
   */
  const locked = failure !== null && (failure.unknown || !failure.rolledBack);
  const formId = useId();
  const summaryId = useId();

  const preview = useMemo(() => previewBatchRename(entries, rules, folderNames), [entries, rules, folderNames]);
  const unchanged = preview.rows.filter(r => r.status === "unchanged").length;
  const invalid = preview.rows.filter(r => r.status === "invalid").length;

  const patch = (p: Partial<BatchRenameRules>) => { setRules(r => ({ ...r, ...p })); if (!locked) setFailure(null); };
  const patchNumbering = (p: Partial<BatchRenameRules["numbering"]>) => patch({ numbering: { ...rules.numbering, ...p } });
  /** A number field's value, or `fallback` while it is blank or half-typed ("-"). */
  const num = (value: string, fallback: number) => (value.trim() === "" || Number.isNaN(Number(value)) ? fallback : Number(value));

  const save = async () => {
    if (!preview.canSave || saving || locked) return;
    setSaving(true);
    setFailure(null);
    const renames = preview.rows.filter(r => r.status === "rename").map(r => ({ entry: r.source, newName: r.newName }));
    const failure = await renameEntries(renames);
    if (!stillOpen.current) {
      // Closed while it ran: the outcome still gets said, but nothing open now is touched.
      useToastStore.getState().push(failure?.error ?? `Renamed ${itemCount(renames.length)}`, failure ? "error" : "success");
      return;
    }
    setSaving(false);
    if (failure) { setFailure(failure); return; }
    useToastStore.getState().push(`Renamed ${itemCount(renames.length)}`, "success");
    onClose();
  };

  return (
    <Dialog
      open
      title={`Rename ${itemCount(entries.length)}`}
      onClose={onClose}
      disableBackdropClose
      size="xl"
      height="fill"
      fullScreenOnPhone
      notification={failure && <FailureReport failure={failure} locked={locked} />}
      footer={
        <>
          <p id={summaryId} aria-live="polite" className="mr-auto self-center text-xs text-gray-400">
            {preview.renames} to rename{unchanged > 0 && ` · ${unchanged} unchanged`}{invalid > 0 && <span className="text-red-400"> · {invalid} with a problem</span>}
          </p>
          <button type="button" onClick={onClose} className={CANCEL}>Cancel</button>
          <button type="submit" form={formId} disabled={!preview.canSave || saving || locked} aria-describedby={summaryId} className={SAVE}>
            {saving ? "Renaming…" : `Rename ${itemCount(preview.renames)}`}
          </button>
        </>
      }
    >
      <form id={formId} onSubmit={(e) => { e.preventDefault(); void save(); }} noValidate
        className="grid gap-4 sm:grid-cols-2 shrink-0 max-h-[45dvh] overflow-y-auto sm:max-h-none sm:overflow-visible">
        <fieldset className="space-y-2 min-w-0">
          <legend className="text-[10px] font-semibold text-gray-500 uppercase tracking-widest mb-1">Find and replace</legend>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label htmlFor={`${formId}-find`} className={LABEL}>Find</label>
              <input id={`${formId}-find`} autoFocus value={rules.find} onChange={(e) => patch({ find: e.target.value })}
                spellCheck={false} autoComplete="off" aria-invalid={preview.error ? true : undefined}
                aria-describedby={`${formId}-pattern`} className={`${INPUT} font-mono`} />
            </div>
            <div>
              <label htmlFor={`${formId}-replace`} className={LABEL}>Replace with</label>
              <input id={`${formId}-replace`} value={rules.replace} onChange={(e) => patch({ replace: e.target.value })}
                spellCheck={false} autoComplete="off" className={`${INPUT} font-mono`} />
            </div>
          </div>
          <div className="flex flex-wrap gap-x-4">
            <label className={CHECK}><input type="checkbox" checked={rules.regex} onChange={(e) => patch({ regex: e.target.checked })} className="accent-blue-500" />Regular expression</label>
            <label className={CHECK}><input type="checkbox" checked={rules.caseSensitive} onChange={(e) => patch({ caseSensitive: e.target.checked })} className="accent-blue-500" />Match case</label>
            <label className={CHECK}><input type="checkbox" checked={rules.replaceAll} onChange={(e) => patch({ replaceAll: e.target.checked })} className="accent-blue-500" />Replace all</label>
          </div>
          <p id={`${formId}-pattern`} aria-live="polite" className="text-xs text-red-400 min-h-4">{preview.error ?? ""}</p>
        </fieldset>

        <fieldset className="space-y-2 min-w-0">
          <legend className="text-[10px] font-semibold text-gray-500 uppercase tracking-widest mb-1">Add</legend>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label htmlFor={`${formId}-prefix`} className={LABEL}>Prefix</label>
              <input id={`${formId}-prefix`} value={rules.prefix} onChange={(e) => patch({ prefix: e.target.value })} spellCheck={false} autoComplete="off" className={`${INPUT} font-mono`} />
            </div>
            <div>
              <label htmlFor={`${formId}-suffix`} className={LABEL}>Suffix</label>
              <input id={`${formId}-suffix`} value={rules.suffix} onChange={(e) => patch({ suffix: e.target.value })} spellCheck={false} autoComplete="off" className={`${INPUT} font-mono`} />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label htmlFor={`${formId}-case`} className={LABEL}>Letter case</label>
              <select id={`${formId}-case`} value={rules.case} onChange={(e) => patch({ case: e.target.value as CaseRule })} className={INPUT}>
                {(Object.keys(CASE_LABELS) as CaseRule[]).map(c => <option key={c} value={c}>{CASE_LABELS[c]}</option>)}
              </select>
            </div>
            <div>
              <label htmlFor={`${formId}-ext`} className={LABEL}>Extension</label>
              <div className="flex gap-2">
                <select id={`${formId}-ext`} value={rules.extension.mode}
                  onChange={(e) => patch({ extension: { ...rules.extension, mode: e.target.value as ExtensionRule } })} className={INPUT}>
                  {(Object.keys(EXTENSION_LABELS) as ExtensionRule[]).map(m => <option key={m} value={m}>{EXTENSION_LABELS[m]}</option>)}
                </select>
                {rules.extension.mode === "change" && (
                  <input value={rules.extension.value} aria-label="New extension" placeholder="jpg"
                    onChange={(e) => patch({ extension: { ...rules.extension, value: e.target.value } })}
                    spellCheck={false} autoComplete="off" className={`${INPUT} font-mono w-20 shrink-0`} />
                )}
              </div>
            </div>
          </div>
        </fieldset>

        <fieldset className="space-y-2 min-w-0 sm:col-span-2">
          <legend className="sr-only">Numbering</legend>
          <label className={CHECK}>
            <input type="checkbox" checked={rules.numbering.enabled} onChange={(e) => patchNumbering({ enabled: e.target.checked })} className="accent-blue-500" />
            Number the entries, in listing order
          </label>
          {rules.numbering.enabled && (
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              <div>
                <label htmlFor={`${formId}-start`} className={LABEL}>Start at</label>
                <input id={`${formId}-start`} type="number" inputMode="numeric" defaultValue={rules.numbering.start}
                  onChange={(e) => patchNumbering({ start: num(e.target.value, 1) })} className={INPUT} />
              </div>
              <div>
                <label htmlFor={`${formId}-step`} className={LABEL}>Step</label>
                <input id={`${formId}-step`} type="number" inputMode="numeric" defaultValue={rules.numbering.step}
                  onChange={(e) => patchNumbering({ step: num(e.target.value, 1) })} className={INPUT} />
              </div>
              <div>
                <label htmlFor={`${formId}-pad`} className={LABEL}>Digits</label>
                <input id={`${formId}-pad`} type="number" inputMode="numeric" min={0} max={9} defaultValue={rules.numbering.pad}
                  onChange={(e) => patchNumbering({ pad: Math.min(9, Math.max(0, num(e.target.value, 0))) })} className={INPUT} />
              </div>
              <div>
                <label htmlFor={`${formId}-pos`} className={LABEL}>Position</label>
                <select id={`${formId}-pos`} value={rules.numbering.position}
                  onChange={(e) => patchNumbering({ position: e.target.value as "prefix" | "suffix" })} className={INPUT}>
                  <option value="prefix">Before the name</option>
                  <option value="suffix">After the name</option>
                </select>
              </div>
              <div>
                <label htmlFor={`${formId}-sep`} className={LABEL}>Separator</label>
                <input id={`${formId}-sep`} value={rules.numbering.separator} onChange={(e) => patchNumbering({ separator: e.target.value })}
                  spellCheck={false} autoComplete="off" className={`${INPUT} font-mono`} />
              </div>
            </div>
          )}
        </fieldset>
      </form>

      <PreviewTable rows={preview.rows} />
    </Dialog>
  );
}

/** How each status of the server's report reads. */
const RESULT_TEXT: Record<BatchItemResult["status"], string> = {
  renamed: "Renamed",
  undone:  "Put back",
  failed:  "Failed",
  skipped: "Not reached",
};

/**
 * What a batch that did not fully go through left behind: the server's report on each
 * rename (which stayed renamed, which were put back, which failed and why), or that no
 * answer came. Locked, it says to close and pick the entries again rather than resubmit.
 */
function FailureReport({ failure, locked }: { failure: BatchRenameFailure; locked: boolean }) {
  const name = (path: string) => path.slice(path.lastIndexOf("/") + 1);
  const report = failure.results.filter(r => r.status !== "skipped" || failure.results.length <= 12);
  return (
    <div role="alert" className="space-y-2 text-sm">
      <p className="text-red-400 break-words whitespace-pre-line">{failure.error}</p>
      {report.length > 0 && (
        <ul aria-label="What happened to each entry" className="max-h-40 overflow-y-auto space-y-0.5 text-xs font-mono">
          {report.map(r => (
            <li key={r.from} className="flex flex-wrap gap-x-2">
              <span className={r.status === "failed" || r.error ? "text-red-300" : r.status === "renamed" ? "text-amber-300" : "text-gray-400"}>
                {RESULT_TEXT[r.status]}
              </span>
              <span className="text-gray-200 break-all">{name(r.from)} → {name(r.to)}</span>
              {r.error && <span className="font-sans text-red-400/90">{r.error}</span>}
            </li>
          ))}
        </ul>
      )}
      {locked && (
        <p className="text-xs text-gray-400">
          The folder has been read again. Close this dialog and select the entries again before renaming more.
        </p>
      )}
    </div>
  );
}

/** The old and new name of every entry, each marked when it is skipped or cannot be used. */
function PreviewTable({ rows }: { rows: PreviewRow<FileEntry>[] }) {
  // The two name columns start wide enough for their longest name, can be dragged (or moved
  // with the arrow keys) to any width, and the table scrolls sideways when they are wider than
  // the dialog, so every name can be read in full. Sized once, from the names when it opens.
  const [nowWidth, setNowWidth] = useState(() => initialColumnWidth(rows.map(r => r.source.name)));
  const [nextWidth, setNextWidth] = useState(() => initialColumnWidth(rows.map(r => r.newName)));
  const fitNow = () => setNowWidth(initialColumnWidth(rows.map(r => r.source.name)));
  const fitNext = () => setNextWidth(initialColumnWidth(rows.map(r => r.newName)));
  const widths = { "--w-now": `${nowWidth}px`, "--w-next": `${nextWidth}px` } as React.CSSProperties;
  // w-max with min-w-full: a row is as wide as its columns (so the table scrolls sideways) but
  // never narrower than the table, so the note column still fills a wide dialog.
  const cols = "grid w-max min-w-full grid-cols-[var(--w-now)_var(--w-next)] sm:grid-cols-[var(--w-now)_var(--w-next)_minmax(14rem,1fr)] gap-x-3";
  return (
    // Focusable, so the keyboard can scroll it both ways.
    <div role="table" aria-label="Preview" tabIndex={0} style={widths}
      className="mt-4 flex-1 min-h-48 overflow-auto rounded-lg border border-gray-800 text-sm focus-visible:outline-2 focus-visible:outline-blue-500">
      <div role="rowgroup" className="sticky top-0 z-10 bg-gray-900 w-max min-w-full">
        <div role="row" className={`${cols} px-3 py-2 text-[10px] font-semibold uppercase tracking-widest text-gray-500 border-b border-gray-800`}>
          <span role="columnheader" className="relative">
            Now
            <ColumnResizer label="Now" width={nowWidth} onWidth={setNowWidth} onFit={fitNow} />
          </span>
          <span role="columnheader" className="relative">
            New name
            <ColumnResizer label="New name" width={nextWidth} onWidth={setNextWidth} onFit={fitNext} />
          </span>
          <span role="columnheader" className="hidden sm:block">Note</span>
        </div>
      </div>
      <div role="rowgroup">
        {rows.map((row, i) => {
          const note = row.status === "invalid" ? row.reason : row.status === "unchanged" ? "Unchanged, skipped" : "";
          return (
            <div
              key={row.source.path}
              role="row"
              className={`${cols} px-3 py-1.5 border-b border-gray-800/60 ${row.status === "invalid" ? "bg-red-500/10" : ""} ${i >= DEFER_FROM ? "[content-visibility:auto] [contain-intrinsic-size:auto_none_auto_2rem]" : ""}`}
            >
              <span role="cell" className="font-mono truncate text-gray-400" title={row.source.name}>{row.source.name}</span>
              <span role="cell" className={`font-mono truncate ${row.status === "unchanged" ? "text-gray-600" : row.status === "invalid" ? "text-red-300" : "text-white"}`} title={row.newName}>
                {row.newName}
                {/* On a phone the note column is hidden: the reason follows the name instead. */}
                {note && <span className="block sm:hidden text-[11px] font-sans text-red-400/90 whitespace-normal">{row.status === "invalid" ? note : ""}</span>}
              </span>
              <span role="cell" className={`hidden sm:block text-xs ${row.status === "invalid" ? "text-red-400" : "text-gray-600"}`}>{note}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * The handle at a preview column's right edge: drag it (mouse, pen or touch) to resize the
 * column, or focus it and use the arrow keys (Shift for bigger steps); a double-click, or Enter,
 * fits the column to its longest name again.
 */
function ColumnResizer({ label, width, onWidth, onFit }: {
  label: string; width: number; onWidth: (width: number) => void; onFit: () => void;
}) {
  const drag = useRef<{ x: number; width: number } | null>(null);
  return (
    <span
      role="separator"
      aria-orientation="vertical"
      aria-label={`Resize the ${label} column`}
      aria-valuemin={PREVIEW_COLUMN_MIN}
      aria-valuemax={PREVIEW_COLUMN_MAX}
      aria-valuenow={width}
      tabIndex={0}
      title="Drag to resize; double-click to fit"
      // A wide, invisible grip over the gap between columns, with a thin line in its middle.
      className="absolute -right-2.5 top-[-0.5rem] bottom-[-0.5rem] w-4 cursor-col-resize touch-none select-none flex justify-center group focus-visible:outline-2 focus-visible:outline-blue-500 rounded"
      onPointerDown={(e) => {
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX, width };
      }}
      onPointerMove={(e) => {
        if (drag.current) onWidth(clampColumnWidth(drag.current.width + e.clientX - drag.current.x));
      }}
      onPointerUp={() => { drag.current = null; }}
      onPointerCancel={() => { drag.current = null; }}
      onDoubleClick={onFit}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 64 : 16;
        if (e.key === "ArrowLeft") onWidth(clampColumnWidth(width - step));
        else if (e.key === "ArrowRight") onWidth(clampColumnWidth(width + step));
        else if (e.key === "Enter") onFit();
        else return;
        e.preventDefault();
      }}
    >
      <span aria-hidden="true" className="w-px h-full bg-gray-700 group-hover:bg-blue-500 group-focus-visible:bg-blue-500" />
    </span>
  );
}
