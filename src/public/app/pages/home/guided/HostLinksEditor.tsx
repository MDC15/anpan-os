import { useEffect, useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import {
  MAX_HOST_LINKS, normalizeLinkHost, normalizeLinkUrl, type HostLink,
} from "../../../../../lib/host-links";

const inp = "w-full min-w-0 bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white font-mono placeholder-gray-600 focus:outline-none focus:border-amber-500 aria-invalid:border-red-500/70";
const caption = "block text-[9px] text-gray-600 uppercase tracking-widest mb-1";

interface Props {
  rows:     HostLink[];
  onChange: (rows: HostLink[]) => void;
  /** Host this page is served from: what a new row starts with. */
  pageHost: string;
}

/** What is wrong with a row as typed, the same rules the server applies; null when fine. */
function rowProblems(rows: readonly HostLink[], i: number): { host: string | null; url: string | null } {
  const row = rows[i]!;
  let host: string | null = null;
  const h = row.host.trim();
  if (h) {
    const norm = normalizeLinkHost(h);
    if (!norm) host = "The host only: no http://, port or path.";
    else {
      const earlier = rows.slice(0, i).findIndex(r => normalizeLinkHost(r.host) === norm);
      if (earlier >= 0) host = `Already in link ${earlier + 1}; only the first is used.`;
    }
  } else if (row.url.trim()) {
    host = "Which host anpan-os is opened at.";
  }
  const url = row.url.trim() && !normalizeLinkUrl(row.url) ? "A full http:// or https:// URL." : null;
  return { host, url };
}

/**
 * Rows of "when anpan-os is opened at <host>, open <url>" for one app.
 *
 * Lets one app open at a LAN port from the LAN and at its own proxied domain from outside:
 * the blank-address default cannot do that, because a proxied domain only ever reaches
 * anpan-os itself. A new row starts with the host this page is on, which is the case being
 * fixed nearly every time.
 */
export function HostLinksEditor({ rows, onChange, pageHost }: Props) {
  const urlInputs = useRef<Array<HTMLInputElement | null>>([]);
  const addButton = useRef<HTMLButtonElement>(null);
  /** Row whose field should take focus after the next render: the URL of a row just added. */
  const [focusRow, setFocusRow] = useState<number | null>(null);

  useEffect(() => {
    if (focusRow === null) return;
    urlInputs.current[focusRow]?.focus();
    setFocusRow(null);
  }, [focusRow]);

  const update = (i: number, patch: Partial<HostLink>) =>
    onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  const add = () => {
    if (rows.length >= MAX_HOST_LINKS) return;
    const here = normalizeLinkHost(pageHost);
    const taken = rows.some(r => normalizeLinkHost(r.host) === here);
    onChange([...rows, { host: here && !taken ? here : "", url: "" }]);
    setFocusRow(rows.length);
  };

  const remove = (i: number) => {
    onChange(rows.filter((_, j) => j !== i));
    // Rows are keyed by position, so removing any but the last leaves focus on the next
    // row's button. Removing the last takes its button away: keep focus nearby, not lost.
    if (i === rows.length - 1) addButton.current?.focus();
  };

  const full = rows.length >= MAX_HOST_LINKS;

  return (
    <div>
      <p id="host-links-label" className="block text-[10px] font-semibold text-gray-500 uppercase tracking-widest mb-1">
        Links by host
        <span className="normal-case font-normal text-gray-600 ml-1">(optional)</span>
      </p>
      <p id="host-links-help" className="text-xs text-gray-500 mb-2">
        When anpan-os is opened at one of these hosts, the app opens at that link instead of the access URL above. The first match wins.
      </p>

      {rows.length > 0 && (
        <ul className="space-y-3 mb-2" aria-labelledby="host-links-label" aria-describedby="host-links-help">
          {rows.map((row, i) => {
            const n = i + 1;
            const problem = rowProblems(rows, i);
            const hostId = `host-link-host-${i}`;
            const urlId  = `host-link-url-${i}`;
            return (
              <li
                key={i}
                className="grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] gap-x-2 gap-y-2 items-start"
              >
                <div>
                  <label htmlFor={hostId} className={caption}>
                    <span className="sr-only">Link {n}: </span>Opened at
                  </label>
                  <input
                    id={hostId}
                    type="text"
                    inputMode="url"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    value={row.host}
                    onChange={e => update(i, { host: e.target.value })}
                    placeholder="anpan.example.com"
                    aria-invalid={problem.host ? true : undefined}
                    aria-describedby={problem.host ? `${hostId}-err` : undefined}
                    className={inp}
                  />
                  {problem.host && <p id={`${hostId}-err`} className="text-[11px] text-red-400 mt-1">{problem.host}</p>}
                </div>
                <div className="col-span-2 sm:col-span-1">
                  <label htmlFor={urlId} className={caption}>
                    <span className="sr-only">Link {n}: </span>Open
                  </label>
                  <input
                    id={urlId}
                    ref={el => { urlInputs.current[i] = el; }}
                    type="url"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    value={row.url}
                    onChange={e => update(i, { url: e.target.value })}
                    placeholder="https://app.example.com/"
                    aria-invalid={problem.url ? true : undefined}
                    aria-describedby={problem.url ? `${urlId}-err` : undefined}
                    className={inp}
                  />
                  {problem.url && <p id={`${urlId}-err`} className="text-[11px] text-red-400 mt-1">{problem.url}</p>}
                </div>
                {/* Beside the host on a phone, at the end of the row from sm up; last in tab order either way. */}
                <button
                  type="button"
                  onClick={() => remove(i)}
                  aria-label={`Remove link ${n}${row.host.trim() ? ` (${row.host.trim()})` : ""}`}
                  title="Remove"
                  className="row-start-1 col-start-2 sm:col-start-3 mt-4 w-9 h-9 flex items-center justify-center rounded-lg border border-gray-700 bg-gray-800 text-gray-400 hover:text-red-400 hover:bg-gray-700 focus:outline-none focus-visible:border-amber-500 transition-colors"
                >
                  <X size={14} />
                </button>
              </li>
            );
          })}
        </ul>
      )}

      <button
        ref={addButton}
        type="button"
        onClick={add}
        // aria-disabled, not disabled: a disabled button cannot take focus, and removing the
        // last row at the limit moves focus here. `add` ignores the click while full.
        aria-disabled={full || undefined}
        aria-describedby={full ? "host-links-full" : undefined}
        className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-400 hover:text-white rounded-lg transition-colors aria-disabled:opacity-40 aria-disabled:cursor-not-allowed aria-disabled:hover:bg-gray-800 aria-disabled:hover:text-gray-400 focus:outline-none focus-visible:border-amber-500"
      >
        <Plus size={12} /> Add link
      </button>
      {full && <p id="host-links-full" className="text-[11px] text-gray-500 mt-1">At most {MAX_HOST_LINKS} links.</p>}
    </div>
  );
}
