import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Trash2, Plus, ArrowRightLeft, Pencil } from "lucide-react";
import { Dialog } from "../../components/Dialog";
import { useFileStore } from "../../stores/fileStore";
import { AddShareDialog } from "./AddShareDialog";
import { EditShareDialog } from "./EditShareDialog";
import { SambaStatusBadge } from "./SambaStatusBadge";
import { sambaStatus } from "./samba-status";
import type { SambaShare } from "./types";

const TABS = [
  { id: "shares",  label: "Shares" },
  { id: "configs", label: "Configs" },
] as const;

type TabId = (typeof TABS)[number]["id"];

const headingClass = "text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2";
const boxClass     = "rounded-lg bg-gray-800/60 border border-gray-700 divide-y divide-gray-700";
const rowClass     = "px-4 py-3 flex flex-wrap items-center gap-x-3 gap-y-2";
const keyClass     = "text-xs text-gray-500 w-24 shrink-0";
const actionClass  = "text-xs px-3 py-1.5 rounded transition-colors disabled:opacity-40 pointer-coarse:min-h-11";
const iconClass    = "p-1.5 rounded text-gray-500 transition-colors disabled:opacity-40 shrink-0 flex items-center justify-center pointer-coarse:min-h-11 pointer-coarse:min-w-11";

/** A share's row is told apart by where it is defined: two files may use one name. */
const shareKey = (share: SambaShare) => `${share.source}:${share.sourceFile ?? ""}:${share.name}`;

interface Props {
  open:         boolean;
  /** The folder shown in Files: marked among the shares, and what Add Share starts from. */
  currentPath:  string;
  onClose:      () => void;
}

function SambaManagerDialogInner({ currentPath, onClose }: Omit<Props, "open">) {
  const {
    shares, sharesError, sambaError, sambaBackend, sambaSetupPresent, sambaStatusFailed,
    loadShares, checkSambaSetup, doSambaSetup, doSambaUnpatch, doSambaRebuild,
    reloadSmbd, reloadingSmbd,
    setSambaError, removeShare, takeOverShare,
  } = useFileStore();

  const [tab,          setTab]          = useState<TabId>("shares");
  const [busy,         setBusy]         = useState(false);
  const [addShareOpen, setAddShareOpen] = useState(false);
  const [editTarget,   setEditTarget]   = useState<SambaShare | null>(null);
  /** The row asking whether its share should really go. */
  const [removing,     setRemoving]     = useState<string | null>(null);

  const id = useId();
  const tabRefs = useRef<Partial<Record<TabId, HTMLButtonElement | null>>>({});
  const addRef  = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /** Set by a removal: focus goes to Add Share once the button can take it again. */
  const focusAdd = useRef(false);

  useEffect(() => {
    if (busy || !focusAdd.current) return;
    focusAdd.current = false;
    addRef.current?.focus();
  }, [busy]);

  // Opened on what the machine says now, without an error left over from an earlier visit.
  useEffect(() => {
    setSambaError("");
    void loadShares();
    void checkSambaSetup();
  }, [setSambaError, loadShares, checkSambaSetup]);

  async function run(action: () => Promise<boolean>) {
    setBusy(true);
    try {
      await action();
      await Promise.all([loadShares(), checkSambaSetup()]);
    } finally {
      setBusy(false);
    }
  }

  /** Arrow keys, Home and End move between the tabs, and the one reached is shown. */
  function onTabKey(e: KeyboardEvent) {
    const at = TABS.findIndex(t => t.id === tab);
    const to = e.key === "ArrowRight" ? (at + 1) % TABS.length
      : e.key === "ArrowLeft" ? (at - 1 + TABS.length) % TABS.length
      : e.key === "Home" ? 0
      : e.key === "End" ? TABS.length - 1
      : -1;
    const next = TABS[to];
    if (!next) return;
    e.preventDefault();
    setTab(next.id);
    tabRefs.current[next.id]?.focus();
  }

  function cancelRemove(key: string) {
    setRemoving(null);
    requestAnimationFrame(() =>
      listRef.current?.querySelector<HTMLButtonElement>(`[data-remove="${CSS.escape(key)}"]`)?.focus());
  }

  async function confirmRemove(name: string) {
    setRemoving(null);
    focusAdd.current = true;
    await run(() => removeShare(name));
  }

  const status = sambaStatus(sambaBackend, sambaStatusFailed);
  const needsSetup = sambaBackend?.capabilities?.requiresSetup !== false;
  const anpanShares = shares.filter((s) => s.source === "anpan");
  const externalShares = shares.filter((s) => s.source === "external");

  const badge = (text: string, classes = "text-gray-400 border-gray-600/40") => (
    <span className={`text-[10px] border rounded-full px-1.5 shrink-0 ${classes}`}>{text}</span>
  );

  const shareRow = (share: SambaShare, actions: ReactNode) => (
    <div className="px-4 py-2.5 flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
      <div className="flex-1 min-w-40">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-sm font-medium text-gray-200 break-all">{share.name}</span>
          {share.source === "external" && badge("external", "text-sky-500 border-sky-500/30")}
          {share.readOnly && badge("ro")}
          {share.path === currentPath && badge("this folder", "text-green-400 border-green-500/30")}
        </div>
        <span className="text-xs text-gray-500 break-all block">{share.path}</span>
        {share.source === "anpan" && share.comment && (
          <span className="text-[11px] text-gray-500 italic break-words">{share.comment}</span>
        )}
      </div>
      {actions}
    </div>
  );

  const sharesPanel = (
    <div ref={listRef} className="space-y-4">
      {/* Shares listed while nothing serves them look like shares that work. */}
      {status === "not-setup" && (
        <div className="rounded-lg bg-amber-500/10 border border-amber-500/30 px-3 py-2 flex flex-wrap items-center gap-2">
          <p className="flex-1 min-w-48 text-xs text-amber-400">
            smb.conf does not include anpan-os's shares yet, so they are not served.
          </p>
          <button type="button" disabled={busy} onClick={() => void run(doSambaSetup)}
            className={`${actionClass} bg-amber-700 hover:bg-amber-600 text-white`}>
            Patch smb.conf
          </button>
        </div>
      )}
      {status === "stopped" && (
        <p className="rounded-lg bg-amber-500/10 border border-amber-500/30 px-3 py-2 text-xs text-amber-400">
          {sambaBackend?.provider === "apple"
            ? sambaBackend.detail
            : "The Samba service is not running, so these shares are not reachable."}
        </p>
      )}

      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wide">Shares ({shares.length})</h3>
        <button
          ref={addRef}
          type="button"
          disabled={busy}
          onClick={() => setAddShareOpen(true)}
          className={`${actionClass} inline-flex items-center gap-1.5 bg-green-700 hover:bg-green-600 text-white`}
        >
          <Plus size={12} aria-hidden="true" /> Add Share
        </button>
      </div>

      {sharesError && <p role="alert" className="text-xs text-red-400">{sharesError}</p>}
      {shares.length === 0 && !sharesError && <p className="text-xs text-gray-500">No shares configured.</p>}

      {anpanShares.length > 0 && (
        <section>
          <h4 className={headingClass}>Managed by anpan-os</h4>
          <ul className={boxClass}>
            {anpanShares.map((share) => {
              const key = shareKey(share);
              return (
                <li key={key}>
                  {removing === key ? (
                    <div role="group" aria-label={`Remove the share ${share.name}?`}
                      className="px-4 py-2.5 flex flex-wrap items-center justify-end gap-2 bg-red-500/10"
                      onKeyDown={(e) => {
                        // Escape answers the question, and must not also close the dialog.
                        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancelRemove(key); }
                      }}>
                      <span className="basis-full min-w-0 text-xs text-gray-300 break-words">
                        Remove the “{share.name}” share? The folder will not be deleted.
                      </span>
                      <button type="button" autoFocus disabled={busy} onClick={() => void confirmRemove(share.name)}
                        className={`${actionClass} bg-red-600 hover:bg-red-700 text-white`}>
                        Remove
                      </button>
                      <button type="button" onClick={() => cancelRemove(key)}
                        className={`${actionClass} text-gray-400 hover:text-white hover:bg-gray-800`}>
                        Cancel
                      </button>
                    </div>
                  ) : shareRow(share, (
                    <div className="flex items-center gap-1">
                      <button type="button" disabled={busy} onClick={() => setEditTarget(share)}
                        title="Edit share" aria-label={`Edit share ${share.name}`}
                        className={`${iconClass} hover:text-blue-400 hover:bg-blue-400/10`}>
                        <Pencil size={13} aria-hidden="true" />
                      </button>
                      <button type="button" disabled={busy} data-remove={key} onClick={() => setRemoving(key)}
                        title="Remove share" aria-label={`Remove share ${share.name}`}
                        className={`${iconClass} hover:text-red-400 hover:bg-red-400/10`}>
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {externalShares.length > 0 && (
        <section>
          <h4 className={headingClass}>External (CasaOS / other)</h4>
          <ul className={boxClass}>
            {externalShares.map((share) => (
              <li key={shareKey(share)}>
                {shareRow(share, (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void run(() => takeOverShare(share.name))}
                    title="Import this share into anpan-os management"
                    aria-label={`Migrate the share ${share.name} to AnpanOS`}
                    className={`${actionClass} inline-flex items-center gap-1.5 bg-sky-700 hover:bg-sky-600 text-white shrink-0`}
                  >
                    <ArrowRightLeft size={11} aria-hidden="true" />
                    Migrate to AnpanOS
                  </button>
                ))}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );

  const configsPanel = (
    <div className="space-y-5">
      {/* Which server publishes these shares, and whether it is ready to. Named explicitly
          because the answer changes what the rest of this tab can do — and because "my
          shares do not appear" is almost always answered here. */}
      <section>
        <h3 className={headingClass}>{sambaBackend?.providerName ?? "Share Backend"}</h3>
        <div className={boxClass}>
          <div className={rowClass}>
            <span className={keyClass}>Service</span>
            <SambaStatusBadge status={status} />
            {sambaBackend?.enabled != null && (
              <span className="text-xs text-gray-500">
                {sambaBackend.enabled ? "Starts at boot" : "Does not start at boot"}
              </span>
            )}
          </div>
          {sambaBackend?.detail && (
            <p className={`px-4 py-3 text-xs break-words ${sambaBackend.ready ? "text-gray-400" : "text-amber-400"}`}>
              {sambaBackend.detail}
            </p>
          )}
        </div>
      </section>

      {/* Samba only. Apple's server has no config file to patch, so offering a "Patch
          smb.conf" button there would be a control that cannot do anything. */}
      {needsSetup && (
        <section>
          <h3 className={headingClass}>smb.conf Integration</h3>
          <div className={boxClass}>
            <div className={rowClass}>
              <span className={keyClass}>Status</span>
              {sambaStatusFailed
                ? <span className="text-xs text-gray-500">Unknown</span>
                : sambaSetupPresent === null
                ? <span className="text-xs text-gray-500">Checking…</span>
                : sambaSetupPresent ? badge("patched", "text-green-400 border-green-500/30")
                : badge("not patched", "text-amber-400 border-amber-500/30")}
            </div>
            <div className={rowClass}>
              <span className={keyClass}>Actions</span>
              <div className="flex gap-2 flex-wrap">
                <button type="button" disabled={busy || sambaSetupPresent === true}
                  onClick={() => void run(doSambaSetup)}
                  className={`${actionClass} bg-blue-700 hover:bg-blue-600 text-white`}>
                  Patch smb.conf
                </button>
                <button type="button" disabled={busy || !sambaSetupPresent}
                  onClick={() => void run(doSambaUnpatch)}
                  className={`${actionClass} bg-gray-700 hover:bg-gray-600 text-gray-200`}>
                  Remove patch
                </button>
              </div>
            </div>
          </div>
        </section>
      )}

      <section>
        <h3 className={headingClass}>Config File</h3>
        <div className={boxClass}>
          <div className={rowClass}>
            <span className={keyClass}>Actions</span>
            <div className="flex gap-2 flex-wrap">
              <button type="button" disabled={busy} onClick={() => void run(doSambaRebuild)}
                className={`${actionClass} bg-amber-700 hover:bg-amber-600 text-white`}>
                Rebuild from DB
              </button>
              <button type="button" disabled={busy || reloadingSmbd} onClick={() => void run(reloadSmbd)}
                className={`${actionClass} bg-gray-700 hover:bg-gray-600 text-gray-200`}>
                {reloadingSmbd ? "Reloading…" : "Reload smbd"}
              </button>
            </div>
          </div>
          <p className="px-4 py-2.5 text-[11px] text-gray-500">
            "Rebuild from DB" regenerates the conf file from the SQLite database — use this if the file was
            accidentally deleted or corrupted.
          </p>
        </div>
      </section>
    </div>
  );

  return (
    <Dialog
      open
      title="Samba Manager"
      size="lg"
      height="fill"
      disableBackdropClose
      onClose={onClose}
      notification={sambaError ? <p role="alert" className="text-xs text-red-400 break-words">{sambaError}</p> : undefined}
      footer={
        <button
          onClick={onClose}
          className="px-4 py-2 rounded-lg text-sm text-gray-300 hover:text-white hover:bg-gray-800 transition-colors"
        >
          Close
        </button>
      }
    >
      <div role="tablist" aria-label="Samba Manager" onKeyDown={onTabKey}
        className="flex gap-1 mb-4 -mt-1 border-b border-gray-800 shrink-0">
        {TABS.map(t => (
          <button
            key={t.id}
            ref={(el) => { tabRefs.current[t.id] = el; }}
            type="button"
            role="tab"
            id={`${id}-tab-${t.id}`}
            aria-selected={tab === t.id}
            aria-controls={`${id}-panel-${t.id}`}
            tabIndex={tab === t.id ? 0 : -1}
            onClick={() => setTab(t.id)}
            className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors -mb-px pointer-coarse:min-h-11 ${
              tab === t.id ? "border-amber-500 text-amber-400" : "border-transparent text-gray-500 hover:text-gray-200"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {TABS.map(t => (
        <div key={t.id} role="tabpanel" id={`${id}-panel-${t.id}`} aria-labelledby={`${id}-tab-${t.id}`}
          hidden={tab !== t.id} className="flex-1 min-h-0 overflow-y-auto">
          {t.id === "shares" ? sharesPanel : configsPanel}
        </div>
      ))}

      {/* A dialog over this one takes Escape for itself: every open Dialog listens on the
          window, so without this one key press would close both. */}
      <div onKeyDown={(e) => {
        if (e.key !== "Escape" || !(addShareOpen || editTarget)) return;
        e.stopPropagation();
        setAddShareOpen(false);
        setEditTarget(null);
      }}>
        <AddShareDialog
          open={addShareOpen}
          initialPath={currentPath}
          onClose={() => { setAddShareOpen(false); void loadShares(); }}
        />
        <EditShareDialog
          open={!!editTarget}
          share={editTarget!}
          onClose={() => { setEditTarget(null); void loadShares(); }}
        />
      </div>
    </Dialog>
  );
}

export function SambaManagerDialog({ open, currentPath, onClose }: Props) {
  if (!open) return null;
  return <SambaManagerDialogInner currentPath={currentPath} onClose={onClose} />;
}
