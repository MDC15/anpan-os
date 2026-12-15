import { AuthSettings } from "./auth-settings";
import type { GuardContext } from "./auth-settings";
import { requestIsLocal } from "./request-locality";
import { OidcLinkStore } from "../stores/oidc-link-store";
import { PasskeyStore } from "../stores/passkey-store";
import { TwoFactorStore } from "../stores/two-factor-store";

/**
 * What the lockout guard needs to know about `userId` signing in again from where this request
 * comes from: whether it is the local network, which address the page is on (passkeys work
 * only there), and which passkeys, linked identities and two-factor sign-in the user has.
 *
 * The page's address comes from its Origin header alone; see the passkey delete route for why
 * nothing else a request carries can say it. Without one, no passkey counts as working here.
 */
export async function guardContextFor(
  userId: number,
  request: Request,
  server: { requestIP(request: Request): { address: string } | null } | null,
): Promise<GuardContext> {
  let hostname: string | null = null;
  const origin = request.headers.get("origin");
  if (origin && origin !== "null") {
    try { hostname = new URL(origin).hostname; } catch { hostname = null; }
  }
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
