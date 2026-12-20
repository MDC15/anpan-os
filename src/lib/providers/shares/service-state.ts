/**
 * Whether the SMB server is there and running.
 *
 * Separate from a provider's status(), which answers whether anpan-os is wired into it: a
 * host can have the include line in place and smbd switched off, and the shares are then
 * configured and unreachable.
 */

import { IS_LINUX } from "../../platform";
import type { ServiceProvider } from "../service";
import type { ShareProvider } from "./types";

export interface ShareServiceState {
  /** An SMB server anpan-os can drive is installed. */
  installed: boolean;
  /** Its daemon is running now. */
  active: boolean;
  /** It starts at boot; null where the service manager cannot say. */
  enabled: boolean | null;
}

/**
 * Ask the service manager about the daemon behind `provider`.
 *
 * @param provider - The active share backend, or null when the host has none.
 * @param manager  - The service manager to ask.
 * @param linux    - Whether this is a Linux host.
 */
export async function shareServiceState(
  provider: Pick<ShareProvider, "id"> | null,
  manager: Pick<ServiceProvider, "state">,
  linux: boolean = IS_LINUX,
): Promise<ShareServiceState> {
  if (!provider) return { installed: false, active: false, enabled: null };

  // Homebrew renames its daemon, because "smbd" on a Mac is Apple's own server.
  const homebrew = !linux && provider.id === "samba";
  // The unit is "smbd" on Debian and Ubuntu, "smb" on the Red Hat family.
  const units = linux ? ["smbd", "smb"] : [homebrew ? "samba-dot-org-smbd" : "smbd"];
  const states = await Promise.all(units.map(unit => manager.state(unit)));

  // Homebrew's Samba has no launchd job this can name, so whether it starts at boot
  // cannot be told from here. A "no" from either unit counts only if neither said yes.
  const boot = homebrew ? [] : states.map(s => s.enabled);

  return {
    installed: true,
    active:    states.some(s => s.active),
    enabled:   boot.includes(true) ? true : boot.includes(false) ? false : null,
  };
}
