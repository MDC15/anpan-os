/**
 * Which env files of a stack anpan-os will read and write, shared by the server and the UI.
 *
 * A stack folder can hold more than `.env`: services name other files under `env_file:`
 * (`gopeed.env`, `oidc.env`), and the editor offers each of them. The server runs as root,
 * so the name is the only thing standing between "edit this stack's env file" and "write
 * any file on the host", and it is kept to a plain basename that can only name an entry
 * directly inside the stack folder.
 */

/** Compose's interpolation file, and the one the editor opens first. */
export const DEFAULT_ENV_FILE = ".env";

/** Longest name accepted; leaves room under NAME_MAX for the backup a save keeps beside it. */
const MAX_NAME_LENGTH = 200;

/**
 * Exactly `.env`, or a name ending in `.env`. Letters, digits, `.`, `_` and `-` only, so no
 * `/` or `\` (no path), no NUL, no spaces or control characters.
 */
const ENV_FILE_NAME_RE = /^(?:\.env|[A-Za-z0-9._-]+\.env)$/;

/**
 * Whether `name` is an env file name anpan-os will touch: `.env` or `<something>.env`, a
 * plain basename. Any `..` is refused outright, even where it would be harmless as a
 * basename (`a..env`), so no spelling of the parent folder can get through.
 */
export function isEnvFileName(name: string): boolean {
  return name.length <= MAX_NAME_LENGTH && ENV_FILE_NAME_RE.test(name) && !name.includes("..");
}

/** `.env` first, then the rest by name: the order the editor shows them in. */
export function sortEnvFiles(names: Iterable<string>): string[] {
  return [...new Set(names)].sort((a, b) =>
    a === DEFAULT_ENV_FILE ? -1 : b === DEFAULT_ENV_FILE ? 1 : a.localeCompare(b));
}

/**
 * An `env_file:` entry as the plain basename it names in the stack folder, or null when it
 * names anything else (a subfolder, an absolute path, a name not ending in `.env`). Compose
 * resolves relative paths against the project folder, so `./gopeed.env` is `gopeed.env`.
 */
function plainRef(path: string): string | null {
  const name = path.startsWith("./") ? path.slice(2) : path;
  return isEnvFileName(name) ? name : null;
}

/**
 * Every `env_file:` path a parsed compose document gives, as written, with the service giving
 * it: in any of Compose's forms (a string, a list of strings, a list of `{ path, required }`).
 * Nothing is filtered; see {@link envFileRefs} for the names the editor offers.
 */
export function envFileEntries(doc: unknown): { service: string; path: string }[] {
  const out: { service: string; path: string }[] = [];
  const services = (doc as { services?: unknown } | null)?.services;
  if (!services || typeof services !== "object") return out;
  for (const [service, def] of Object.entries(services as Record<string, unknown>)) {
    const raw = (def as { env_file?: unknown } | null)?.env_file;
    const entries: unknown[] = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
    for (const entry of entries) {
      const path = typeof entry === "object" && entry !== null ? (entry as { path?: unknown }).path : entry;
      if (typeof path === "string") out.push({ service, path });
    }
  }
  return out;
}

/**
 * The env files a parsed compose document names under its services' `env_file:`, in any of
 * Compose's forms, mapped to the services naming each. Only names {@link isEnvFileName}
 * accepts are kept, so the result can be offered for editing as it stands.
 */
export function envFileRefs(doc: unknown): Map<string, string[]> {
  const refs = new Map<string, string[]>();
  for (const { service, path } of envFileEntries(doc)) {
    const name = plainRef(path);
    if (!name) continue;
    const users = refs.get(name) ?? [];
    if (!users.includes(service)) users.push(service);
    refs.set(name, users);
  }
  return refs;
}
