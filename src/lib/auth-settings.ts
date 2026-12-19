import { eq } from "drizzle-orm";
import { config } from "../config";
import { db } from "../db/index";
import { appSettings } from "../db/schema";

/**
 * How people may sign in, changed at runtime from Server settings → Authentication.
 *
 * Kept as one JSON value in app_settings, read once and cached until the next save. An install
 * that never saved any behaves exactly as before this existed: password everywhere, passkeys
 * on, OpenID Connect off.
 *
 * config.toml's `auth.disable_login_method` is a lock above all of this: a method it turns off
 * stays off whatever is saved here, and saving cannot turn it back on. It is the way to switch
 * a method off for good, outside the reach of anyone signed in to the web UI.
 *
 * Password sign-in can be limited to the local network but never turned off from here: the
 * identity provider runs as a stack behind the reverse proxy on this same machine, so when
 * either is down, the password on the LAN is the way back in.
 */

/** Where password sign-in (and first-time setup) is accepted. */
export type PasswordScope = "everywhere" | "local";

/**
 * A round trip to the provider that succeeded, and for which issuer, client and secret. The
 * secret as {@link secretFingerprint}: a new or removed secret is a client the provider may
 * refuse, and needs its own test.
 */
export interface OidcVerification { issuer: string; clientId: string; secret: string; at: number }

/** Sign-in with an OpenID Connect provider such as Pocket ID. */
export interface OidcSettings {
  /** Shown on the sign-in page. Only takes effect while {@link verified} matches. */
  enabled: boolean;
  /** Exactly as the provider names itself in its discovery document and tokens. */
  issuer: string;
  clientId: string;
  /** Never sent to the browser. Empty for a public client (PKCE only). */
  clientSecret: string;
  /** The sign-in button's text. */
  label: string;
  /** Cleared by any change of issuer, client ID or secret: a test proves one client, not the next. */
  verified: OidcVerification | null;
}

export interface StoredAuthSettings {
  passwordScope: PasswordScope;
  passkeys: boolean;
  /** Two-factor sign-in must stay on for the password to be enough to start a sign-in. */
  requireTwoFactor: boolean;
  oidc: OidcSettings;
}

/** What a save sends. A blank secret keeps the stored one; see {@link applyInput}. */
export interface AuthSettingsInput {
  passwordScope: PasswordScope;
  passkeys: boolean;
  requireTwoFactor: boolean;
  oidc: {
    enabled: boolean;
    issuer: string;
    clientId: string;
    clientSecret?: string;
    clearClientSecret?: boolean;
    label: string;
  };
}

/** Methods config.toml has turned off. */
export interface AuthLocks { password: boolean; passkeys: boolean }

export const DEFAULT_OIDC_LABEL = "Sign in with OpenID Connect";
export const OIDC_LABEL_MAX = 64;
export const OIDC_CLIENT_ID_MAX = 256;
export const OIDC_SECRET_MAX = 1024;
export const OIDC_ISSUER_MAX = 512;

const KEY = "auth_settings";

/** A fresh copy of the defaults. */
export function defaultAuthSettings(): StoredAuthSettings {
  return {
    passwordScope: "everywhere",
    passkeys: true,
    requireTwoFactor: false,
    oidc: { enabled: false, issuer: "", clientId: "", clientSecret: "", label: DEFAULT_OIDC_LABEL, verified: null },
  };
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const isObject = (v: Json | undefined): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: Json | undefined, fallback: string) => (typeof v === "string" ? v : fallback);
const bool = (v: Json | undefined, fallback: boolean) => (typeof v === "boolean" ? v : fallback);

/**
 * The stored value read field by field; anything missing or of the wrong type is its default.
 * A value that does not parse at all is the defaults, with a warning: the sign-in page must
 * still work when the row is damaged.
 */
export function parseStored(raw: string | null): StoredAuthSettings {
  const settings = defaultAuthSettings();
  if (raw === null) return settings;
  let parsed: Json;
  try { parsed = JSON.parse(raw) as Json; } catch {
    console.warn("[auth] the saved authentication settings are not valid JSON; using the defaults");
    return settings;
  }
  if (!isObject(parsed)) return settings;
  settings.passwordScope = parsed.passwordScope === "local" ? "local" : "everywhere";
  settings.passkeys = bool(parsed.passkeys, true);
  settings.requireTwoFactor = bool(parsed.requireTwoFactor, false);
  const oidc = parsed.oidc;
  if (isObject(oidc)) {
    const v = oidc.verified;
    settings.oidc = {
      enabled:      bool(oidc.enabled, false),
      issuer:       str(oidc.issuer, ""),
      clientId:     str(oidc.clientId, ""),
      clientSecret: str(oidc.clientSecret, ""),
      label:        str(oidc.label, "") || DEFAULT_OIDC_LABEL,
      // One without a secret fingerprint predates it, and proves nothing about the secret.
      verified: isObject(v) && typeof v.issuer === "string" && typeof v.clientId === "string" && typeof v.secret === "string" && typeof v.at === "number"
        ? { issuer: v.issuer, clientId: v.clientId, secret: v.secret, at: v.at }
        : null,
    };
  }
  return settings;
}

/**
 * What a verification keeps of the client secret: enough to tell it changed, nothing to use.
 * SHA-256, salted with a label; the secret itself is in the same stored value anyway.
 */
export function secretFingerprint(secret: string): string {
  return new Bun.CryptoHasher("sha256").update(`anpan-os oidc client secret\0${secret}`).digest("hex");
}

/** Whether a round trip has succeeded with these exact issuer, client ID and secret. */
export function oidcVerified(oidc: OidcSettings): boolean {
  return !!oidc.verified && !!oidc.issuer && !!oidc.clientId
    && oidc.verified.issuer === oidc.issuer && oidc.verified.clientId === oidc.clientId
    && oidc.verified.secret === secretFingerprint(oidc.clientSecret);
}

/** Which client a flow runs as: issuer, client ID and {@link secretFingerprint}. */
export interface OidcClientIdentity { issuer: string; clientId: string; secret: string }

/** The client the settings name now. */
export function oidcClientIdentity(oidc: OidcSettings): OidcClientIdentity {
  return { issuer: oidc.issuer, clientId: oidc.clientId, secret: secretFingerprint(oidc.clientSecret) };
}

/** Whether the settings still name `client`: a flow or test started with it is still about them. */
export function sameOidcClient(oidc: OidcSettings, client: OidcClientIdentity): boolean {
  const now = oidcClientIdentity(oidc);
  return now.issuer === client.issuer && now.clientId === client.clientId && now.secret === client.secret;
}

/** Whether there is enough to start a flow with: an issuer and a client ID. */
export function oidcConfigured(oidc: OidcSettings): boolean {
  return !!oidc.issuer && !!oidc.clientId;
}

/** Whether the sign-in page offers the provider: turned on, and proven with this configuration. */
export function oidcUsable(oidc: OidcSettings): boolean {
  return oidc.enabled && oidcVerified(oidc);
}

/**
 * The settings a save would store. A method config.toml locks keeps its stored value, so a
 * save from a page that showed it locked cannot change it behind the lock. A blank secret
 * keeps the old one; `clearClientSecret` removes it, for a public client.
 */
export function applyInput(current: StoredAuthSettings, input: AuthSettingsInput, locks: AuthLocks): StoredAuthSettings {
  const issuer = input.oidc.issuer.trim();
  const clientId = input.oidc.clientId.trim();
  const newSecret = input.oidc.clientSecret ?? "";
  const clientSecret = input.oidc.clearClientSecret ? "" : newSecret !== "" ? newSecret : current.oidc.clientSecret;
  const sameClient = issuer === current.oidc.issuer && clientId === current.oidc.clientId && clientSecret === current.oidc.clientSecret;
  return {
    passwordScope: locks.password ? current.passwordScope : input.passwordScope,
    passkeys: locks.passkeys ? current.passkeys : input.passkeys,
    requireTwoFactor: input.requireTwoFactor,
    oidc: {
      enabled: input.oidc.enabled,
      issuer,
      clientId,
      clientSecret,
      label: input.oidc.label.trim() || DEFAULT_OIDC_LABEL,
      verified: sameClient ? current.oidc.verified : null,
    },
  };
}

/**
 * Why an issuer URL cannot be used, or null. HTTPS, or plain HTTP to this machine's loopback
 * (a provider under test): the token exchange carries the client secret and the ID token, and
 * neither may cross a network in the clear.
 */
export function issuerProblem(issuer: string): string | null {
  let url: URL;
  try { url = new URL(issuer); } catch { return "The issuer must be a full URL, like https://id.example.com"; }
  if (url.search || url.hash || url.username || url.password) return "The issuer URL must not have a query, fragment or user name";
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return null;
  return "The issuer must be an https:// URL";
}

/** localhost, 127/8 or ::1. */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "::1" || /^127\.\d+\.\d+\.\d+$/.test(h);
}

/** What the guard knows about the person saving and where they are. */
export interface GuardContext {
  /** The request comes from the local network; see lib/request-locality. */
  local: boolean;
  /**
   * The hostname of the page that sent it, where a passkey could be used: null when it is not
   * known, or when `passkey_allowed_origins` does not list the page's origin (passkey sign-in
   * is refused there, so no passkey counts as a way in from it).
   */
  hostname: string | null;
  /** The user has two-factor sign-in on. */
  hasTotp: boolean;
  /** The addresses the user's passkeys work at. */
  passkeyHosts: readonly string[];
  /** How many identities the user has linked at an issuer. */
  oidcLinksAt: (issuer: string) => number;
  locks: AuthLocks;
}

/** The ways the user could sign in again from where they are now, under `settings`. */
export function waysIn(settings: StoredAuthSettings, ctx: GuardContext): ("password" | "passkey" | "oidc")[] {
  const ways: ("password" | "passkey" | "oidc")[] = [];
  if (!ctx.locks.password && (settings.passwordScope === "everywhere" || ctx.local)) ways.push("password");
  // A passkey works only at the address it was made at.
  if (settings.passkeys && !ctx.locks.passkeys && ctx.hostname !== null && ctx.passkeyHosts.includes(ctx.hostname)) ways.push("passkey");
  if (oidcUsable(settings.oidc) && ctx.oidcLinksAt(settings.oidc.issuer) > 0) ways.push("oidc");
  return ways;
}

/**
 * Why `next` may not be saved, or null when it may.
 *
 * Besides checking each field, it refuses what would leave the person saving with no way to
 * sign in again from where they are. On the local network the password always works (unless
 * config.toml turns it off), so this only ever bites from a public address.
 */
export function settingsProblem(current: StoredAuthSettings, next: StoredAuthSettings, ctx: GuardContext): string | null {
  const { oidc } = next;
  if (oidc.issuer.length > OIDC_ISSUER_MAX) return "The issuer URL is too long";
  if (oidc.issuer) {
    const problem = issuerProblem(oidc.issuer);
    if (problem) return problem;
  }
  if (oidc.clientId.length > OIDC_CLIENT_ID_MAX) return "The client ID is too long";
  if (oidc.clientSecret.length > OIDC_SECRET_MAX) return "The client secret is too long";
  if (oidc.label.length > OIDC_LABEL_MAX) return `The button label must be at most ${OIDC_LABEL_MAX} characters`;
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (/[\u0000-\u001f\u007f]/.test(oidc.label + oidc.clientId + oidc.issuer)) return "The OpenID Connect fields must not contain control characters";

  if (oidc.enabled && !oidcConfigured(oidc)) return "Enter the issuer URL and client ID before turning OpenID Connect sign-in on";
  if (oidc.enabled && !oidcVerified(oidc)) {
    return current.oidc.enabled && !oidcVerified({ ...oidc, verified: current.oidc.verified })
      ? "Changing the issuer, client ID or client secret needs a new successful test: turn sign-in with it off, save, then Test"
      : "Test the connection first: sign-in with the provider can be turned on after one test succeeds";
  }

  if (next.requireTwoFactor && !current.requireTwoFactor && !ctx.hasTotp) {
    return "Turn on two-factor sign-in for your account first (Account → Security)";
  }

  if (waysIn(next, ctx).length === 0) {
    return "This would leave you no way to sign in from this address: "
      + "password sign-in would be local-network only, and you have no passkey here and no linked, tested OpenID Connect sign-in. "
      + "Keep one of them, or make this change from the local network.";
  }
  return null;
}

/**
 * The saved settings, cached, and what they mean once config.toml's locks are applied.
 * Static, like the stores: there is one set per server.
 */
export class AuthSettings {
  private static cached: StoredAuthSettings | null = null;

  /** The saved settings (defaults when none were ever saved). Callers must not mutate it. */
  static get(): StoredAuthSettings {
    if (!this.cached) {
      const row = db.select().from(appSettings).where(eq(appSettings.key, KEY)).get();
      this.cached = parseStored(row?.value ?? null);
    }
    return this.cached;
  }

  /** Store `settings` and drop the cache. */
  static save(settings: StoredAuthSettings): void {
    const value = JSON.stringify(settings);
    db.insert(appSettings).values({ key: KEY, value }).onConflictDoUpdate({ target: appSettings.key, set: { value } }).run();
    this.cached = null;
  }

  /** Back to the defaults: as if never saved. */
  static reset(): void {
    db.delete(appSettings).where(eq(appSettings.key, KEY)).run();
    this.cached = null;
  }

  /** Forget the cached copy, for a write made around this class. */
  static invalidate(): void {
    this.cached = null;
  }

  /** Methods config.toml turns off. Read every time: it is the lock, never stale. */
  static locks(): AuthLocks {
    const off = config.disabledLoginMethods;
    return { password: off.has("form"), passkeys: off.has("passkey") };
  }

  /** Whether password sign-in (and setup) is accepted for a request, local or not. */
  static passwordAllowed(local: boolean): boolean {
    return !this.locks().password && (this.get().passwordScope === "everywhere" || local);
  }

  /**
   * Whether config.toml's `passkey_allowed_origins` lets a page at `origin` use passkeys.
   * An empty list accepts every origin.
   */
  static passkeyOriginAllowed(origin: string): boolean {
    const list = config.passkeyAllowedOrigins;
    return list.length === 0 || list.includes(origin);
  }

  /** Whether passkeys may be used and registered. */
  static passkeysOn(): boolean {
    return !this.locks().passkeys && this.get().passkeys;
  }

  /** Whether the sign-in page offers the provider. */
  static oidcUsable(): boolean {
    return oidcUsable(this.get().oidc);
  }

  /**
   * Record a successful round trip with `client` — only if it is still the configured one: a
   * test that finishes after the settings changed proves nothing about them.
   */
  static markVerified(client: OidcClientIdentity, at: number = Date.now()): boolean {
    const current = this.get();
    if (!sameOidcClient(current.oidc, client)) return false;
    // Field by field: `client` may be a whole flow, whose verifier and nonce stay out of storage.
    const verified = { issuer: client.issuer, clientId: client.clientId, secret: client.secret, at };
    this.save({ ...current, oidc: { ...current.oidc, verified } });
    return true;
  }
}
