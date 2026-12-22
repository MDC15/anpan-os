import { open } from "node:fs/promises";

/**
 * macOS privacy protection (TCC) and what anpan-os does about it.
 *
 * anpan-os runs as a root launchd daemon, and on macOS root is not enough: Desktop,
 * Documents, Downloads, iCloud Drive and removable or network volumes stay closed to a
 * program that has not been granted Full Disk Access. The kernel answers EPERM
 * ("Operation not permitted"), which the Files routes used to flatten into "Not found".
 * Everything here takes the platform and the failure as arguments so it can be tested
 * without a Mac.
 */

/**
 * Where the platform is read from. An object with a getter rather than a constant so a
 * test can stand in for a Mac, the way tests already do for `config.filesRoot`.
 */
export const host = {
  get platform(): NodeJS.Platform { return process.platform; },
};

/** Whether this process may read the privacy database: the standard Full Disk Access probe. */
export type FullDiskAccess = "granted" | "denied" | "unknown" | "not-applicable";

/** Readable only by a program with Full Disk Access, on every supported macOS. */
export const TCC_DB = "/Library/Application Support/com.apple.TCC/TCC.db";

/** The launchd label the installer registers, for the restart command in the hint. */
const SERVICE_TARGET = "system/io.anpan.anpan-os";

/** The errno of a failed fs call, if it has one. */
function errnoOf(err: unknown): string | undefined {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

/**
 * True when `err` is macOS refusing this program access to a protected folder or file.
 *
 * Only EPERM counts. EACCES is an ordinary permission failure (mode bits, ACLs), and
 * telling someone to grant Full Disk Access for it would send them to the wrong fix.
 * Off macOS the answer is always no, so behaviour there is unchanged.
 */
export function isPrivacyDenial(err: unknown, platform: NodeJS.Platform = host.platform): boolean {
  return platform === "darwin" && errnoOf(err) === "EPERM";
}

/**
 * The text shown when macOS blocks a path, kept in one place so the Files dialog, the
 * Doctor and the docs say the same thing. `execPath` is the real program to add, since
 * a source run and an installed binary are different entries in the Full Disk Access list.
 */
export function fullDiskAccessHint(execPath: string = process.execPath): string {
  return [
    "To fix it:",
    `1. Open System Settings → Privacy & Security → Full Disk Access.`,
    `2. Add ${execPath} (the + button, or drag it in) and turn it on.`,
    `3. Restart the service: sudo launchctl kickstart -k ${SERVICE_TARGET}`,
  ].join("\n");
}

/** The 403 message for a path macOS refused, with the fix underneath. */
export function privacyDenialMessage(path: string, execPath: string = process.execPath): string {
  return `macOS is blocking anpan-os from opening ${path}. `
    + "Desktop, Documents, Downloads, iCloud Drive and external or network volumes are "
    + `protected until a program is given Full Disk Access.\n\n${fullDiskAccessHint(execPath)}`;
}

/** Opens the privacy database for reading and lets go again; throws the errno on refusal. */
async function openTccDb(): Promise<void> {
  const handle = await open(TCC_DB, "r");
  await handle.close();
}

/**
 * Whether this process has Full Disk Access.
 *
 * EPERM/EACCES from the probe means the grant is missing. A missing file or any other error
 * proves nothing either way, so those are "unknown" and callers should say nothing rather
 * than warn on a guess.
 */
export async function fullDiskAccessStatus(
  platform: NodeJS.Platform = host.platform,
  probe: () => Promise<void> = openTccDb,
): Promise<FullDiskAccess> {
  if (platform !== "darwin") return "not-applicable";
  try {
    await probe();
    return "granted";
  } catch (err) {
    const code = errnoOf(err);
    return code === "EPERM" || code === "EACCES" ? "denied" : "unknown";
  }
}
