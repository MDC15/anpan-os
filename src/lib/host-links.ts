/**
 * Host links: where a stack's web UI is, by how anpan-os itself was opened.
 *
 * One machine is often reached several ways — a LAN IP, an mDNS name, a domain behind a
 * reverse proxy — and a service reachable from one of them may need a different URL from
 * another (a proxied subdomain instead of a LAN port). A stack holds a short list of rows
 * "when anpan-os is opened at <host>, open <url>"; the first row whose host is the page's
 * own host wins.
 *
 * Shared by the server, which validates and stores the rows, and the browser, which
 * matches them. Nothing here may import server-only modules.
 */

/** One row: the anpan-os page host it applies to, and the URL to open from there. */
export interface HostLink {
  /** Hostname or IP the anpan-os page is served from: lowercase, no scheme, port or path. */
  host: string;
  /** Full http(s) URL of the stack's web UI as seen from that host. */
  url: string;
}

/** Rows a stack may hold. A handful covers every way one machine is reached. */
export const MAX_HOST_LINKS = 10;

/** Long enough for any real URL, short enough that a row cannot bloat every stack poll. */
const MAX_URL_LENGTH = 2048;

const IPV4_OCTET = "(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
/** Dotted-quad IPv4 without leading zeros (which some parsers read as octal). */
const IPV4_RE = new RegExp(`^${IPV4_OCTET}(\\.${IPV4_OCTET}){3}$`);
/** One DNS label: letters, digits and inner hyphens, at most 63 characters. */
const LABEL_RE = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/**
 * The host as `window.location.hostname` would report it, or null when `raw` is not a bare
 * hostname or IP.
 *
 * A port, scheme, path or userinfo is refused rather than stripped: the field names the
 * host anpan-os is opened at, and a value that only partly says that would match nothing
 * without telling anyone why. IPv6 comes back bracketed, the way browsers report it, and an
 * internationalised name as its punycode form, for the same reason.
 */
export function normalizeLinkHost(raw: string): string | null {
  let host = raw.trim().toLowerCase();
  if (!host || host.length > 253 || /[/?#@\\\s%]/.test(host)) return null;

  // IPv6, bracketed or bare. The platform parser decides validity and canonical form.
  if (host.startsWith("[") || (host.match(/:/g)?.length ?? 0) > 1) {
    const inner = host.startsWith("[") ? (host.endsWith("]") ? host.slice(1, -1) : "") : host;
    if (!inner || !/^[0-9a-f:.]+$/.test(inner)) return null;
    try { return new URL(`http://[${inner}]/`).hostname; } catch { return null; }
  }
  if (host.includes(":")) return null;          // host:port
  if (IPV4_RE.test(host)) return host;

  // An internationalised name: compare in punycode, as location.hostname does. Punycode is
  // longer than what was typed, so the length is checked again on what comes out.
  if (/[\u0080-\uffff]/.test(host)) {
    try { host = new URL(`http://${host}/`).hostname; } catch { return null; }
    if (host.length > 253) return null;
  }
  const labels = host.split(".");
  if (!labels.every(l => LABEL_RE.test(l))) return null;
  // An all-numeric last label makes the URL parser read the name as an IPv4 number
  // ("1234" is 0.0.4.210), so it would never be the hostname a browser reports.
  if (/^\d+$/.test(labels[labels.length - 1]!)) return null;
  return host;
}

/**
 * The URL normalised, or null unless it is an absolute http(s) URL with a host.
 *
 * Userinfo is refused: "https://good.example@evil.example/" reads as one host and opens
 * another, and the URL ends up as a clickable link on the dashboard.
 *
 * The length limit applies to the normalised form, which is what is stored and read back:
 * percent-encoding and punycode can make it many times longer than what was typed, and a
 * row saved over the limit would be dropped when read.
 */
export function normalizeLinkUrl(raw: string): string | null {
  const text = raw.trim();
  if (!text || text.length > MAX_URL_LENGTH) return null;
  let url: URL;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password || !url.hostname) return null;
  return url.href.length > MAX_URL_LENGTH ? null : url.href;
}

/** What `checkHostLinks` decided: the column value to store, or why the rows were refused. */
export type HostLinksCheck =
  | { ok: true; value: string | null }
  | { ok: false; error: string };

/**
 * Validate rows sent by a client and turn them into the stored column value.
 *
 * Strict, unlike {@link parseHostLinks}: a person is editing these, so a row that would be
 * silently dropped later is refused now with the row it is in. An empty list stores null.
 */
export function checkHostLinks(rows: readonly HostLink[] | null): HostLinksCheck {
  if (rows === null || rows.length === 0) return { ok: true, value: null };
  if (rows.length > MAX_HOST_LINKS) {
    return { ok: false, error: `At most ${MAX_HOST_LINKS} host links per app; got ${rows.length}` };
  }
  const out: HostLink[] = [];
  for (const [i, row] of rows.entries()) {
    const n = i + 1;
    const host = normalizeLinkHost(row.host);
    if (!host) {
      return { ok: false, error: `Host link ${n}: "${row.host}" is not a hostname or IP address. Give the host only, with no scheme, port or path.` };
    }
    const url = normalizeLinkUrl(row.url);
    if (!url) {
      return { ok: false, error: `Host link ${n}: "${row.url}" is not a full http:// or https:// URL.` };
    }
    const earlier = out.findIndex(r => r.host === host);
    if (earlier >= 0) {
      // Only the first would ever be used, so the second is a mistake, not a fallback.
      return { ok: false, error: `Host link ${n}: ${host} is already in link ${earlier + 1}.` };
    }
    out.push({ host, url });
  }
  return { ok: true, value: JSON.stringify(out) };
}

/**
 * The rows stored in a stack's `host_links` column.
 *
 * Defensive: the column may have been written by an older build, restored from a backup or
 * edited by hand, so anything unreadable yields no rows rather than an error, and each row
 * that does not validate is dropped on its own.
 */
export function parseHostLinks(stored: string | null | undefined): HostLink[] {
  if (!stored) return [];
  let raw: unknown;
  try { raw = JSON.parse(stored); } catch { return []; }
  return Array.isArray(raw) ? cleanHostLinks(raw) : [];
}

/** The well-formed rows of an untrusted array, normalised, first {@link MAX_HOST_LINKS} only. */
export function cleanHostLinks(raw: readonly unknown[]): HostLink[] {
  const out: HostLink[] = [];
  for (const item of raw) {
    if (out.length >= MAX_HOST_LINKS) break;
    if (!item || typeof item !== "object") continue;
    const { host, url } = item as Record<string, unknown>;
    if (typeof host !== "string" || typeof url !== "string") continue;
    const h = normalizeLinkHost(host);
    const u = normalizeLinkUrl(url);
    if (h && u) out.push({ host: h, url: u });
  }
  return out;
}

/**
 * The URL of the first row whose host is `pageHost`, or null when none matches.
 *
 * Rows are re-checked here: they reach the browser as JSON, and a row that does not
 * validate is skipped so a later valid one can still match.
 */
export function matchHostLink(rows: readonly unknown[] | null | undefined, pageHost: string): string | null {
  if (!rows?.length) return null;
  const here = normalizeLinkHost(pageHost) ?? pageHost.trim().toLowerCase();
  return cleanHostLinks(rows).find(r => r.host === here)?.url ?? null;
}
