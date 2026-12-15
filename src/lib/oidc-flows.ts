/**
 * Sign-ins with the identity provider that have left for it and not yet come back.
 *
 * Everything a callback needs is held here, server-side, under the flow's random `state`:
 * what it is for, the PKCE verifier and nonce, the exact redirect URI, and — for linking and
 * testing — the user and session that started it. The callback cannot rely on the session
 * cookie for any of that: it arrives as a cross-site navigation from the provider, and a
 * SameSite=Strict cookie is not sent on one.
 *
 * Each flow is also bound to the browser that started it, by a random value in a short-lived
 * SameSite=Lax cookie (which a top-level navigation does carry). Without it, someone could
 * start a sign-in, stop at the provider's redirect, and hand the link to another person, whose
 * browser would then finish the sign-in into the first one's account.
 */

/** What a flow is for. */
export type OidcIntent = "login" | "link" | "test";

export interface OidcFlow {
  intent: OidcIntent;
  /** The settings it started with; the callback refuses it if they changed meanwhile. */
  issuer: string;
  clientId: string;
  /** The client secret's fingerprint (auth-settings' secretFingerprint), likewise. */
  secret: string;
  redirectUri: string;
  codeVerifier: string;
  nonce: string;
  /** SHA-256 of the browser-binding cookie's value. */
  browserHash: string;
  /** For link and test: who started it, and from which session. */
  userId?: number;
  sid?: string;
  expiresAt: number;
}

/** The browser-binding cookie. Its path keeps it off every other request. */
export const FLOW_COOKIE = "anpan_oidc";
export const FLOW_COOKIE_PATH = "/api/auth/oidc";

/** SHA-256, hex: what is kept of the browser-binding value. */
export function hashBinding(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

export class OidcFlows {
  private readonly flows = new Map<string, OidcFlow>();

  constructor(
    private readonly now: () => number = Date.now,
    /** Ten minutes: long enough to sign in at the provider, passkey prompt and all. */
    readonly ttlMs = 10 * 60_000,
    /**
     * A bound for each of the two kinds — sign-ins anyone may start, and the links and tests
     * of someone signed in — so a flood of starts cannot grow the map without end.
     */
    private readonly max = 200,
  ) {}

  /**
   * Hold a flow under `state` until its callback, or until it expires.
   *
   * When its kind is full, the oldest of that kind goes. Sign-in starts need no session, so
   * anyone can make many; counted apart, they never push out a signed-in user's link or test.
   * The oldest go rather than the new one being refused: refused, a burst of starts would shut
   * everyone out of signing in for the flows' whole lifetime; evicting, only for as long as it
   * keeps up.
   */
  hold(state: string, flow: Omit<OidcFlow, "expiresAt">): void {
    this.prune();
    const anonymous = flow.intent === "login";
    const ofKind = [...this.flows].filter(([, f]) => (f.intent === "login") === anonymous);
    // Maps iterate in insertion order: the first of the kind is its oldest.
    for (let i = 0; i <= ofKind.length - this.max; i++) this.flows.delete(ofKind[i]![0]);
    this.flows.set(state, { ...flow, expiresAt: this.now() + this.ttlMs });
  }

  /** The flow for `state`, removed: each is finished once. Null when unknown or expired. */
  take(state: string): OidcFlow | null {
    const flow = this.flows.get(state);
    if (!flow) return null;
    this.flows.delete(state);
    return flow.expiresAt >= this.now() ? flow : null;
  }

  get size(): number {
    return this.flows.size;
  }

  private prune(): void {
    const now = this.now();
    for (const [state, flow] of this.flows) if (flow.expiresAt < now) this.flows.delete(state);
  }
}

export const oidcFlows = new OidcFlows();

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

/**
 * The page a callback answers with.
 *
 * With `continueTo`, it moves on there by itself. That step is why this is a page and not a
 * redirect: the callback is a cross-site navigation, and a redirect from it stays cross-site,
 * so a SameSite=Strict session cookie just set would not be sent with the app's first load —
 * it would come up signed out. A navigation this same-origin page starts is same-site, and
 * carries the cookie. Meta refresh and a script both do it; the link is for when neither runs.
 */
export function callbackPage(opts: { title: string; message: string; continueTo?: string; linkTo?: string; linkLabel?: string; ok: boolean }): Response {
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
  const target = opts.continueTo ?? opts.linkTo ?? "/";
  const label = opts.linkLabel ?? (opts.continueTo ? "Continue" : "Back to anpan-os");
  const auto = opts.continueTo
    ? `<meta http-equiv="refresh" content="0;url=${escapeHtml(opts.continueTo)}">`
      + `<script nonce="${nonce}">location.replace(${JSON.stringify(opts.continueTo).replace(/</g, "\\u003c")})</script>`
    : "";
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(opts.title)} · anpan-os</title>
${auto}
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#030712;color:#e5e7eb;font:14px/1.5 system-ui,sans-serif;padding:1rem;box-sizing:border-box}
  main{max-width:28rem;width:100%;background:#111827;border:1px solid #1f2937;border-radius:.75rem;padding:1.5rem}
  h1{font-size:1.05rem;margin:0 0 .5rem;color:${opts.ok ? "#86efac" : "#fca5a5"}}
  p{margin:0 0 1rem;color:#9ca3af;overflow-wrap:anywhere}
  a{display:inline-block;color:#fff;background:#2563eb;padding:.5rem .9rem;border-radius:.5rem;text-decoration:none;min-height:1.5rem}
</style>
</head>
<body>
<main>
<h1>${escapeHtml(opts.title)}</h1>
<p>${escapeHtml(opts.message)}</p>
<a href="${escapeHtml(target)}">${escapeHtml(label)}</a>
</main>
</body>
</html>`;
  return new Response(html, {
    status: opts.ok ? 200 : 400,
    headers: {
      "content-type": "text/html; charset=utf-8",
      // The URL holds the one-time code: keep it out of caches and of any Referer.
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      "x-content-type-options": "nosniff",
    },
  });
}
