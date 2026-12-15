import { isIPv4, isIPv6 } from "node:net";

/**
 * Whether a request came from the local network, for "password sign-in only on the local
 * network".
 *
 * No single part of a request can say so on its own. The Host header is the client's to
 * write, so `Host: 192.168.1.10` proves nothing. The socket peer is the reverse proxy's
 * address for everything that comes through one — Nginx Proxy Manager sits on a private
 * docker network, so the whole internet would look local by its address alone. So all three
 * must agree:
 *
 *  1. the Host names this machine the way only a LAN client does: an IP literal,
 *     `localhost`, or an mDNS `.local` name — never a public domain;
 *  2. the connection itself comes from a loopback or private address;
 *  3. the request carries no proxy header (`X-Forwarded-For`, `X-Real-IP`, `Forwarded`,
 *     `X-Forwarded-Host`). A proxy adds them; a LAN browser never sends them. A client that
 *     adds one itself only makes its own request count as remote.
 *
 * A client on the LAN that forges a public Host only refuses itself. A client on the
 * internet cannot get a private socket address except through a proxy, which adds headers.
 */

/** Headers a reverse proxy adds; any one of them means the request was relayed. */
const PROXY_HEADERS = ["x-forwarded-for", "x-real-ip", "forwarded", "x-forwarded-host"] as const;

/** The parts of a request the decision needs. */
export interface LocalityInput {
  /** The Host header, as sent. */
  host: string | null;
  /** The socket peer's address (`server.requestIP`), or null where there is none. */
  peer: string | null;
  /** The request's headers, to look for proxy headers. */
  headers: Headers;
}

/** Whether every sign says this request came straight from the local network. */
export function isLocalRequest({ host, peer, headers }: LocalityInput): boolean {
  if (PROXY_HEADERS.some(name => headers.has(name))) return false;
  if (peer === null || !isPrivateAddress(peer)) return false;
  const hostname = hostnameOfHost(host);
  return hostname !== null && isLocalHostname(hostname);
}

/** The same, for an Elysia handler's `request` and `server`. */
export function requestIsLocal(
  request: Request,
  server: { requestIP(request: Request): { address: string } | null } | null,
): boolean {
  return isLocalRequest({
    host: request.headers.get("host"),
    peer: server?.requestIP(request)?.address ?? null,
    headers: request.headers,
  });
}

/**
 * The hostname of a Host header — lowercased, IPv6 without brackets, no trailing dot — or
 * null when it is missing or not a valid host. Parsed by URL, so `0x7f.1` comes back as the
 * `127.0.0.1` a browser would also have reached.
 */
export function hostnameOfHost(host: string | null): string | null {
  if (!host?.trim()) return null;
  // A Host is host[:port], nothing more: anything URL would read as a path, user or query
  // means the header is not one.
  if (/[\s/\\?#@]/.test(host.trim())) return null;
  try {
    const name = new URL(`http://${host.trim()}`).hostname.toLowerCase();
    const bare = name.startsWith("[") && name.endsWith("]") ? name.slice(1, -1) : name;
    return bare.replace(/\.$/, "") || null;
  } catch {
    return null;
  }
}

/** An IP literal, `localhost`, or a `.local` mDNS name. */
export function isLocalHostname(hostname: string): boolean {
  if (isIPv4(hostname) || isIPv6(hostname)) return true;
  if (hostname === "localhost") return true;
  return hostname.endsWith(".local") && hostname.length > ".local".length;
}

/**
 * Loopback or private: 127/8, 10/8, 172.16/12, 192.168/16, ::1, fc00::/7 and fe80::/10, and
 * IPv4 addresses written inside IPv6 (`::ffff:192.168.1.5`, as a dual-stack socket reports
 * them). Anything that does not parse is not private.
 */
export function isPrivateAddress(address: string): boolean {
  const bare = address.replace(/%.*$/, "");   // an IPv6 zone id, as in fe80::1%eth0
  if (isIPv4(bare)) return isPrivateV4(bare.split(".").map(Number));
  const words = parseIPv6(bare);
  if (words === null) return false;
  // ::ffff:a.b.c.d — an IPv4 address on a dual-stack socket.
  if (words.slice(0, 5).every(w => w === 0) && words[5] === 0xffff) {
    return isPrivateV4([words[6]! >> 8, words[6]! & 0xff, words[7]! >> 8, words[7]! & 0xff]);
  }
  if (words.slice(0, 7).every(w => w === 0) && words[7] === 1) return true;   // ::1
  if ((words[0]! & 0xfe00) === 0xfc00) return true;                           // fc00::/7
  if ((words[0]! & 0xffc0) === 0xfe80) return true;                           // fe80::/10
  return false;
}

function isPrivateV4([a, b]: number[]): boolean {
  if (a === 127 || a === 10) return true;
  if (a === 172 && b! >= 16 && b! <= 31) return true;
  return a === 192 && b === 168;
}

/** An IPv6 address as eight 16-bit words, or null if it is not one. */
function parseIPv6(address: string): number[] | null {
  if (!isIPv6(address)) return null;
  let text = address.toLowerCase();
  // A trailing dotted IPv4 part stands for the last two words.
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted[1]!.split(".").map(Number) as [number, number, number, number];
    text = text.slice(0, -dotted[1]!.length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split("::") as [string, string | undefined];
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const missing = 8 - left.length - right.length;
  const all = tail === undefined ? left : [...left, ...Array<string>(missing).fill("0"), ...right];
  if (all.length !== 8) return null;
  return all.map(w => Number.parseInt(w, 16));
}
