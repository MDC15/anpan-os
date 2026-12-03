import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Loader2, Trash2 } from "lucide-react";
import { Dialog } from "../../components/Dialog";
import { InlineConfirm } from "../account/InlineConfirm";
import { INPUT, LABEL, QUIET_BUTTON } from "../account/styles";
import { api } from "../../lib/api";

interface CommandRow {
  id: number;
  systemUser: string;
  cwd: string;
  command: string;
  startedAt: string | Date;
  endedAt: string | Date | null;
  exitCode: number | null;
}

/** How a command ended, in words: colour alone would not say it. */
function outcome(row: CommandRow): { text: string; className: string } {
  if (row.exitCode === null) return { text: "no result", className: "text-gray-500" };
  // 128 + SIGINT: Ctrl+C, which is how many commands are meant to end.
  if (row.exitCode === 130) return { text: "interrupted", className: "text-gray-400" };
  return row.exitCode === 0
    ? { text: "succeeded", className: "text-green-400" }
    : { text: `failed (${row.exitCode})`, className: "text-red-400" };
}

/** The commands run in browser terminals: look, search, and clear. */
export function CommandsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Dialog open={open} onClose={onClose} title="Commands" size="lg" minHeight="min(30rem, 80dvh)">
      {open && <Commands />}
    </Dialog>
  );
}

/** Mounted while the dialog is open, so each opening starts fresh. */
function Commands() {
  const searchId = useId();
  const [search, setSearch] = useState("");
  const [rows, setRows] = useState<CommandRow[] | null>(null);
  const [more, setMore] = useState(false);
  /** The search the rows answer, which is not the typed one until its answer is here. */
  const [shown, setShown] = useState("");
  const [recording, setRecording] = useState(true);
  const [error, setError] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [clearing, setClearing] = useState(false);

  // Each request has a number, and only the newest one's answer is shown: a slow answer to
  // "doc" must not replace the one to "docker".
  const generation = useRef(0);
  const load = useCallback(async (term: string, before?: number) => {
    const mine = ++generation.current;
    try {
      const { data, error } = await api.api.terminal.commands.get({ query: { search: term || undefined, before } });
      if (mine !== generation.current) return;
      if (error) throw new Error(`The server answered ${error.status}.`);
      setRows(old => (before === undefined ? data.commands : [...(old ?? []), ...data.commands]));
      setMore(data.more);
      setShown(term);
      setRecording(data.recording);
      setError("");
    } catch (e) {
      if (mine === generation.current) setError(`Could not load the commands. ${e instanceof Error ? e.message : ""}`);
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => void load(search.trim()), search ? 200 : 0);
    return () => clearTimeout(timer);
  }, [search, load]);

  const loadMore = async () => {
    const last = rows?.at(-1);
    if (!last) return;
    setLoadingMore(true);
    await load(shown, last.id);
    setLoadingMore(false);
  };

  const clear = async () => {
    setClearing(true);
    const { error } = await api.api.terminal.commands.delete().catch(() => ({ error: true }));
    setClearing(false);
    setConfirming(false);
    if (error) setError("Could not clear the commands.");
    else await load(search.trim());
  };

  return (
    <div className="space-y-4">
      <p className="text-xs text-gray-400 text-pretty">
        {recording
          ? "Commands run in these terminals are recorded by the shell (bash and zsh). Start one with a space to leave it out. What runs inside sudo -i, ssh or a script is not listed, only the command that started it."
          : "Recording is turned off: config.toml has record_commands = false under [terminal]."}
      </p>

      <div className="flex flex-wrap items-end gap-3">
        <div className="flex-1 min-w-48">
          <label htmlFor={searchId} className={LABEL}>Search commands and folders</label>
          <input id={searchId} type="search" value={search} onChange={e => setSearch(e.target.value)} autoComplete="off" spellCheck={false} className={INPUT} />
        </div>
        <InlineConfirm
          label="Clear" icon={<Trash2 size={12} aria-hidden="true" />} confirmLabel="Clear all" busyLabel="Clearing…" subject="all recorded commands"
          confirming={confirming} busy={clearing} disabled={!rows?.length}
          onAsk={() => setConfirming(true)} onCancel={() => setConfirming(false)} onConfirm={() => void clear()}
        />
      </div>

      {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
      {rows === null && !error && <Loader2 size={16} aria-label="Loading" className="animate-spin motion-reduce:animate-none text-gray-500" />}
      {rows?.length === 0 && (
        <p className="text-sm text-gray-500">{search.trim() ? "Nothing matches." : "No commands recorded yet."}</p>
      )}

      {!!rows?.length && (
        <ul className="divide-y divide-gray-800">
          {rows.map(row => {
            const { text, className } = outcome(row);
            const started = new Date(row.startedAt);
            return (
              <li key={row.id} className="py-2.5">
                <code className="block font-mono text-sm text-gray-100 whitespace-pre-wrap wrap-anywhere">{row.command}</code>
                <p className="mt-1 text-xs text-gray-400 wrap-anywhere">
                  <time dateTime={started.toISOString()}>{started.toLocaleString()}</time>
                  {" · "}{row.systemUser} in {row.cwd}{" · "}<span className={className}>{text}</span>
                </p>
              </li>
            );
          })}
        </ul>
      )}
      {more && shown === search.trim() && (
        <button type="button" onClick={() => void loadMore()} disabled={loadingMore} className={QUIET_BUTTON}>
          {loadingMore && <Loader2 size={12} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />}
          Show older
        </button>
      )}
    </div>
  );
}
