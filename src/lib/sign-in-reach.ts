import { AuthSettings } from "./auth-settings";
import type { GuardContext } from "./auth-settings";
import { hostnameOfHost, requestIsLocal } from "./request-locality";
import { clientUsesHttps } from "./session-auth";
import { OidcLinkStore } from "../stores/oidc-link-store";
import { PasskeyStore } from "../stores/passkey-store";
import { TwoFactorStore } from "../stores/two-factor-store";

/**
 * The origin of the page a request came from: its Origin header, or null.
 *
 * With `forDisplay`, a request without one — a same-origin GET, which browsers send without
 * Origin — falls back to its Host. Host is the client's to write, so that is good for showing
 * the page what holds where it is, never for a decision: a guard that relied on it could be
 * talked into counting a passkey that does not work at the real address.
 */
function pageOrigin(request: Request, forDisplay: boolean): string | null {
  const origin = request.headers.get("origin");
  if (origin && origin !== "null") {
    try { return new URL(origin).origin; } catch { return null; }
  }
  if (!forDisplay) return null;
  const host = request.headers.get("host");
  if (hostnameOfHost(host) === null) return null;
  try { return new URL(`${clientUsesHttps(request) ? "https" : "http"}://${host!.trim()}`).origin; } catch { return null; }
}

/**
 * What the lockout guard needs to know about `userId` signing in again from where this request
 * comes from: whether it is the local network, which address the page is on (passkeys work
 * only there, and only where passkey_allowed_origins lets them), and which passkeys, linked
 * identities and two-factor sign-in the user has.
 *
 * For a check, the page's address comes from its Origin header alone; see the passkey delete
 * route for why nothing else a request carries can say it. Without one, no passkey counts as
 * working here. `forDisplay` (the settings page's read-only view) may fall back to Host; see
 * {@link pageOrigin}.
 */
export async function guardContextFor(
  userId: number,
  request: Request,
  server: { requestIP(request: Request): { address: string } | null } | null,
  { forDisplay = false }: { forDisplay?: boolean } = {},
): Promise<GuardContext> {
  const origin = pageOrigin(request, forDisplay);
  // The hostname as the passkey routes take an rpId from an origin, so the two always agree.
  const hostname = origin && AuthSettings.passkeyOriginAllowed(origin) ? new URL(origin).hostname : null;
  const passkeys = await PasskeyStore.findByUserId(userId);
  return {
    local: requestIsLocal(request, server),
    hostname,
    hasTotp: await TwoFactorStore.isEnabled(userId),
    passkeyHosts: passkeys.map(p => p.rpId),
    oidcLinksAt: issuer => OidcLinkStore.countAt(userId, issuer),
    locks: AuthSettings.locks(),
  };
}
