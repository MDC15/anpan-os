/** What the Samba server on this machine is doing, in one word for the UI. */

import type { ShareBackend } from "./types";

export type SambaStatus =
  | "checking"        // not asked yet
  | "unknown"         // the last check failed
  | "not-installed"   // no SMB server anpan-os can drive
  | "not-setup"       // installed, but smb.conf does not include anpan-os's shares
  | "stopped"         // set up, but the server is not running
  | "running";

export const SAMBA_STATUS_LABEL: Record<SambaStatus, string> = {
  "checking":      "Checking…",
  "unknown":       "Unknown",
  "not-installed": "Not installed",
  "not-setup":     "Not set up",
  "stopped":       "Stopped",
  "running":       "Running",
};

/**
 * @param backend - The last status the server gave, or null before the first.
 * @param failed  - Whether the last check failed, which makes `backend` doubtful.
 */
export function sambaStatus(backend: ShareBackend | null, failed: boolean): SambaStatus {
  if (failed) return "unknown";
  if (!backend) return "checking";
  if (!backend.provider) return "not-installed";
  // Only a backend with a config file to include (Samba) has a setup step; for one without,
  // `ready` says no more than whether it is running.
  if (backend.capabilities?.requiresSetup !== false && !backend.ready) return "not-setup";
  return backend.active ? "running" : "stopped";
}
