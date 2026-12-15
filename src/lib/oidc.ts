import { createRemoteJWKSet, errors as joseErrors, jwtVerify } from "jose";
import type { JWTPayload, JWTVerifyGetKey } from "jose";
import { isLoopbackHost, issuerProblem } from "./auth-settings";

/**
 * The relying-party half of OpenID Connect's authorization code flow, for sign-in with
 * Pocket ID (or any conforming provider).
 *
 * Built on `jose`, already in the dependency tree through @elysiajs/jwt, rather than on
 * `openid-client`: what is needed — discovery, PKCE, one token request and an ID token check
 * against the provider's keys — is a page of code, and keeping it here leaves no second
 * library's defaults to audit. The ID token comes straight from the token endpoint over TLS,
 * and is still verified in full: signature against the provider's published keys, issuer,
 * audience, expiry and the nonce this flow sent.
 */

/** What the discovery document must say. */
export interface ProviderMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  token_endpoint_auth_methods_supported?: string[];
}

/** The client a flow runs as: the settings it started with. */
export interface OidcClientConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
}

/** Who the provider says signed in. */
export interface OidcIdentity {
  issuer: string;
  subject: string;
  /** Email or preferred username, for display only; never matched to an account. */
  label: string | null;
}

/** A failure to show the person: what went wrong, in words they can act on. */
export class OidcError extends Error {}

/** A fresh random value, base64url: states, nonces and PKCE verifiers. */
export function randomToken(bytes = 32): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");
}

/** The PKCE S256 challenge for a verifier. */
export function pkceChallenge(verifier: string): string {
  return new Bun.CryptoHasher("sha256").update(verifier).digest("base64url");
}

const HTTP_TIMEOUT_MS = 10_000;
const DISCOVERY_TTL_MS = 10 * 60_000;
const LABEL_MAX = 128;

/**
 * Whether a discovered endpoint URL is usable: HTTPS, or plain HTTP to loopback, as for the
 * issuer — the token endpoint carries the client secret and returns the ID token. Unlike the
 * issuer it may carry a query (OpenID Connect Discovery allows one; the parameters added to
 * the authorization endpoint are appended to it), but no fragment or user name.
 */
export function endpointUsable(value: unknown): value is string {
  if (typeof value !== "string") return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.hash || url.username || url.password) return false;
  return url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname));
}

/** Fetch with a timeout, turning network failures into an OidcError that names the place. */
async function fetchFrom(what: string, url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  } catch (err) {
    const reason = err instanceof Error && err.name === "TimeoutError" ? "it did not answer in time" : "it could not be reached";
    throw new OidcError(`Could not get ${what} from ${url}: ${reason}`);
  }
}

/** A JSON object from a response, or an OidcError. */
async function jsonObject(what: string, res: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await res.json();
    if (typeof body === "object" && body !== null && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch { /* fall through */ }
  throw new OidcError(`The ${what} is not JSON`);
}

export class OidcClient {
  private readonly discovered = new Map<string, { metadata: ProviderMetadata; expiresAt: number }>();
  private readonly keySets = new Map<string, JWTVerifyGetKey>();

  /**
   * The provider's metadata from `<issuer>/.well-known/openid-configuration`, cached for ten
   * minutes. Its `issuer` must be the configured one exactly: the ID token's `iss` is checked
   * against it, and a provider calling itself something else is misconfigured or not the one meant.
   */
  async discover(issuer: string): Promise<ProviderMetadata> {
    const cached = this.discovered.get(issuer);
    if (cached && cached.expiresAt > Date.now()) return cached.metadata;

    const problem = issuerProblem(issuer);
    if (problem) throw new OidcError(problem);
    const url = `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`;
    const res = await fetchFrom("the provider's configuration", url, { headers: { accept: "application/json" } });
    if (!res.ok) throw new OidcError(`The provider's configuration at ${url} answered ${res.status} — check the issuer URL`);
    const doc = await jsonObject("provider's configuration", res);

    if (doc.issuer !== issuer) {
      throw new OidcError(`The provider calls itself ${JSON.stringify(doc.issuer)}, not ${JSON.stringify(issuer)}. Use exactly its name as the issuer URL.`);
    }
    const endpoints = ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const;
    for (const key of endpoints) {
      if (!endpointUsable(doc[key])) {
        throw new OidcError(`The provider's configuration has no usable ${key}`);
      }
    }
    const methods = doc.token_endpoint_auth_methods_supported;
    const metadata: ProviderMetadata = {
      issuer,
      authorization_endpoint: doc.authorization_endpoint as string,
      token_endpoint: doc.token_endpoint as string,
      jwks_uri: doc.jwks_uri as string,
      token_endpoint_auth_methods_supported: Array.isArray(methods) ? methods.filter((m): m is string => typeof m === "string") : undefined,
    };
    this.discovered.set(issuer, { metadata, expiresAt: Date.now() + DISCOVERY_TTL_MS });
    return metadata;
  }

  /** Forget what was discovered, so the next flow reads the provider afresh (after a settings change). */
  forget(): void {
    this.discovered.clear();
    this.keySets.clear();
  }

  /** Where to send the browser: the provider's authorization endpoint with this flow's values. */
  async authorizationUrl(client: OidcClientConfig, params: { redirectUri: string; state: string; nonce: string; codeVerifier: string }): Promise<string> {
    const provider = await this.discover(client.issuer);
    const url = new URL(provider.authorization_endpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", client.clientId);
    url.searchParams.set("redirect_uri", params.redirectUri);
    url.searchParams.set("scope", "openid profile email");
    url.searchParams.set("state", params.state);
    url.searchParams.set("nonce", params.nonce);
    url.searchParams.set("code_challenge", pkceChallenge(params.codeVerifier));
    url.searchParams.set("code_challenge_method", "S256");
    return url.toString();
  }

  /**
   * Trade the code for tokens and verify the ID token: the identity that signed in. Throws
   * OidcError with a reason to show for anything that does not check out.
   */
  async finish(client: OidcClientConfig, params: { code: string; redirectUri: string; codeVerifier: string; nonce: string }): Promise<OidcIdentity> {
    const provider = await this.discover(client.issuer);

    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: params.code,
      redirect_uri: params.redirectUri,
      code_verifier: params.codeVerifier,
    });
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
    const methods = provider.token_endpoint_auth_methods_supported;
    if (!client.clientSecret) {
      body.set("client_id", client.clientId);                    // a public client: PKCE alone
    } else if (!methods || methods.includes("client_secret_basic")) {
      // The spec's default. Both parts are form-encoded first (RFC 6749 §2.3.1).
      const enc = (s: string) => encodeURIComponent(s).replace(/%20/g, "+");
      headers.authorization = `Basic ${btoa(`${enc(client.clientId)}:${enc(client.clientSecret)}`)}`;
    } else {
      body.set("client_id", client.clientId);
      body.set("client_secret", client.clientSecret);
    }

    const res = await fetchFrom("tokens", provider.token_endpoint, { method: "POST", headers, body });
    const tokens = await jsonObject("token response", res);
    if (!res.ok) {
      const reason = [tokens.error, tokens.error_description].filter(v => typeof v === "string").join(": ");
      throw new OidcError(`The provider refused the sign-in (${res.status}${reason ? `, ${reason}` : ""}). Check the client ID, the client secret and the callback URL registered there.`);
    }
    if (typeof tokens.id_token !== "string") throw new OidcError("The provider sent no ID token: is the scope openid allowed for this client?");

    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(tokens.id_token, this.keysFor(provider.jwks_uri), {
        issuer: provider.issuer,
        audience: client.clientId,
        clockTolerance: 60,
        requiredClaims: ["sub", "exp", "iat", "nonce"],
      }));
    } catch (err) {
      throw new OidcError(`The ID token did not verify: ${describeJoseError(err)}`);
    }
    if (payload.nonce !== params.nonce) throw new OidcError("The ID token is not for this sign-in (its nonce does not match)");
    // With several audiences, the token must say it was issued to this client.
    if (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== client.clientId) {
      throw new OidcError("The ID token was issued to another client");
    }
    if (typeof payload.sub !== "string" || payload.sub === "") throw new OidcError("The ID token names no subject");

    const label = [payload.email, payload.preferred_username, payload.name].find((v): v is string => typeof v === "string" && v.trim() !== "");
    return { issuer: provider.issuer, subject: payload.sub, label: label ? label.trim().slice(0, LABEL_MAX) : null };
  }

  /** The provider's key set, fetched when first needed and refreshed by jose as keys rotate. */
  private keysFor(jwksUri: string): JWTVerifyGetKey {
    let keys = this.keySets.get(jwksUri);
    if (!keys) {
      keys = createRemoteJWKSet(new URL(jwksUri), { timeoutDuration: HTTP_TIMEOUT_MS });
      this.keySets.set(jwksUri, keys);
    }
    return keys;
  }
}

/** A jose failure in plain words. */
function describeJoseError(err: unknown): string {
  if (err instanceof joseErrors.JWTExpired) return "it has expired (is this machine's clock right?)";
  if (err instanceof joseErrors.JWTClaimValidationFailed) return `its ${err.claim} claim is wrong (${err.reason})`;
  if (err instanceof joseErrors.JWSSignatureVerificationFailed) return "its signature does not match the provider's keys";
  if (err instanceof joseErrors.JWKSNoMatchingKey) return "no key of the provider's matches it";
  if (err instanceof Error) return err.message;
  return String(err);
}

/** The one client the routes use. */
export const oidcClient = new OidcClient();
