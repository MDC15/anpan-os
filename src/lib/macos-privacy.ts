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
  /** How this server was started, which decides whose Full Disk Access applies (see launchKindOf). */
  get launchKind(): LaunchKind { return launchKindOf(process.env); },
};

/** The installed launchd service, or anything else (a terminal, `sudo anpan-os` by hand). */
export type LaunchKind = "service" | "manual";

/** The launchd label the installer registers; launchd sets XPC_SERVICE_NAME to it for the job it starts. */
const SERVICE_LABEL = "io.anpan.anpan-os";

/**
 * Whether this process is the installed service. Under launchd the job's label is in
 * XPC_SERVICE_NAME; a process started from a terminal has "0" or nothing there. It matters
 * because macOS attributes a terminal-started process to the terminal application, so the
 * grant that helps is the terminal's, and restarting the service restarts something else.
 */
export function launchKindOf(env: Record<string, string | undefined>): LaunchKind {
  return env.XPC_SERVICE_NAME === SERVICE_LABEL ? "service" : "manual";
}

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
export function fullDiskAccessHint(execPath: string = process.execPath, kind: LaunchKind = "service"): string {
  if (kind === "manual") return manualLaunchHint();
  return [
    "To fix it:",
    `1. Open System Settings → Privacy & Security → Full Disk Access.`,
    `2. Add ${execPath} (the + button, or drag it in) and turn it on.`,
    `3. Restart the service: sudo launchctl kickstart -k ${SERVICE_TARGET}`,
  ].join("\n");
}

/** What the evidence says about why macOS refused a path. */
export type DenialCause =
  /** In a place the privacy protection guards, unlocked, and the grant is not there: most likely the grant. */
  | "privacy"
  /** The item carries the immutable ("locked") flag. */
  | "locked"
  /** The item is protected by the system (SIP). */
  | "system"
  /** Where the privacy protection would apply, but the grant is there: refused for some other reason. */
  | "granted-but-refused"
  /** Nothing to go on. */
  | "unknown";

/** Flags `ls -ldO` can show for an item, as a list; "-" and anything odd are none. */
export function parseFlags(line: string): string[] {
  // "perms links owner group flags size month day time name", the flags a comma-joined word or "-".
  const field = line.trim().split(/\s+/)[4];
  if (!field || field === "-" || !/^[a-z,]+$/.test(field)) return [];
  return field.split(",").filter(Boolean);
}

/** The flags `ls -ldO` reports for `path`, or "" if it cannot be asked. */
async function lsFlags(path: string): Promise<string> {
  try {
    const proc = Bun.spawn(["/bin/ls", "-ldO", path], { stdout: "pipe", stderr: "ignore", stdin: "ignore", env: { LC_ALL: "C" } });
    const [out] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return out;
  } catch {
    return "";
  }
}

/** What the file's flags and the grant probe look up; replaceable so a test can say what they find. */
export const probes: { tcc: () => Promise<void>; flags: (path: string) => Promise<string> } = {
  tcc: openTccDb,
  flags: lsFlags,
};

/** Places the privacy protection guards, for anyone's home folder, and external or network volumes. */
const PRIVACY_PLACES: RegExp[] = [
  /^\/Users\/[^/]+\/(Desktop|Documents|Downloads)(\/|$)/,
  /^\/Users\/[^/]+\/Library\/(Mobile Documents|Mail|Messages|Safari)(\/|$)/,
  /^\/Volumes\/[^/]+(\/|$)/,
];
/** The system's own folders, closed even to root by System Integrity Protection. /usr/local is not one. */
const SYSTEM_PLACES: RegExp[] = [/^\/(System|bin|sbin)(\/|$)/, /^\/usr(?!\/local(\/|$))(\/|$)/];

/** The two lists, open so a test can name a folder of its own as one of the protected places. */
export const places = { privacy: PRIVACY_PLACES, system: SYSTEM_PLACES };

/** What was being attempted: reading or listing, or changing something. */
export type Operation = "read" | "write";

/**
 * Why macOS most likely refused `path`, from what can be known: the item's flags (a locked or
 * restricted item is certain), where it is, and whether anpan-os already has the grant.
 *
 * A lock (the immutable flag) and System Integrity Protection stop *changes*, not reading, so a
 * refused read or listing is never put down to either: only the privacy protection (or
 * something exotic, such as a management profile) refuses a read.
 *
 * Nothing here proves it: macOS never says which of its protections said no. So the answer is
 * a likelihood the message words as one, and "privacy" only when the place is one the privacy
 * protection guards, nothing locks the item, and the grant is not there.
 */
export function classifyDenial(rawPath: string, flags: readonly string[], grant: FullDiskAccess, op: Operation): DenialCause {
  // /System/Volumes/Data/Users/me is /Users/me: one folder, two spellings, and only the second
  // is not the system's.
  const path = withoutDataVolume(rawPath);
  if (op === "write") {
    if (flags.some(f => /^(uchg|schg|uimmutable|simmutable)$/.test(f))) return "locked";
    if (flags.includes("restricted") || places.system.some(re => re.test(path))) return "system";
  }
  // With the grant there, the privacy protection is not what refused, wherever this is.
  if (grant === "granted") return "granted-but-refused";
  return places.privacy.some(re => re.test(path)) ? "privacy" : "unknown";
}

/** `/System/Volumes/Data/<x>` as `/<x>`: the writable half of the system volume under its other name. */
function withoutDataVolume(path: string): string {
  return path.replace(/^\/System\/Volumes\/Data(?=\/|$)/, "") || "/";
}

/**
 * `text` as one literal shell word: in single quotes, which expand nothing ($HOME, backticks,
 * $(...)), with each single quote inside closed, escaped and reopened. A command shown to be
 * pasted must do what it says for any folder name.
 */
export function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** What the grant is, in one paragraph: broad, and why a service can have no narrower one. */
const GRANT_SCOPE =
  "Full Disk Access is a broad permission: it lets anpan-os (running as root, and used by everyone who can sign in " +
  "and use Files) read protected data such as Messages, Mail and Safari history, not only the folder that failed. " +
  "A background service has no narrower choice: macOS shows its per-folder prompts only to programs with a window.";

/**
 * The 403 message for a path macOS refused, by what is known of why (see classifyDenial).
 *
 * "Operation not permitted" is mostly the privacy protection, but a locked item (the immutable
 * flag, Finder's "Locked") and one the system protects (SIP) give the same error, and
 * Full Disk Access opens neither. A grant is suggested only where it is the likely remedy,
 * or where nothing says otherwise, and then as a possibility, with what it opens up.
 */
export function denialMessage(
  path: string,
  cause: DenialCause,
  execPath: string = process.execPath,
  kind: LaunchKind = host.launchKind,
  /**
   * The existing item whose flags were looked at. It is `path` unless something was being made
   * that does not exist yet, when it is the folder it was to be made in: that is what is locked.
   */
  item: string = path,
): string {
  const subject = item === path ? "the item" : `its folder ${item}`;
  const target = shellQuote(item);
  switch (cause) {
    case "locked":
      return `macOS refused anpan-os access to ${path} ("Operation not permitted"): ${subject} is locked (the immutable flag, `
        + `Finder's Locked option). Unlock ${item === path ? "it" : "the folder"} (Finder → Get Info → untick Locked, or `
        + `\`chflags nouchg ${target}\` in a terminal) and try again. Full Disk Access does not help with this.`;
    case "system":
      return `macOS refused anpan-os access to ${path} ("Operation not permitted"): ${subject} is protected by macOS itself `
        + "(System Integrity Protection), which not even root can change, and nothing can be granted to open it.";
    case "granted-but-refused":
      return `macOS refused anpan-os access to ${path} ("Operation not permitted"), although anpan-os has Full Disk Access. `
        + "The privacy protection is not the cause: the item may be locked or restricted by something else, such as a "
        + "management profile.";
    case "privacy":
      return `macOS is blocking anpan-os from opening ${path}. `
        + "Desktop, Documents, Downloads, iCloud Drive and external or network volumes are protected until a program "
        + `is given Full Disk Access.\n\n${fullDiskAccessHint(execPath, kind)}\n\n${GRANT_SCOPE}\n\n`
        + "If anpan-os already has Full Disk Access, the cause is something else, such as a locked item.";
    case "unknown":
      return `macOS refused anpan-os access to ${path} ("Operation not permitted"). The cause is not clear from here: `
        + "it can be macOS's privacy protection, or the item can be locked or protected by the system. "
        + `If it is the privacy protection, this may fix it:\n\n${fullDiskAccessHint(execPath, kind)}\n\n${GRANT_SCOPE}`;
  }
}

/**
 * The advice when this server was started by hand from a terminal rather than as the installed
 * service: macOS attributes it to the terminal application, so that is what gets the grant,
 * and restarting means quitting the terminal and starting anpan-os again, not launchctl.
 */
function manualLaunchHint(): string {
  return [
    "To fix it (anpan-os was started from a terminal, so macOS counts it as that terminal):",
    "1. Open System Settings → Privacy & Security → Full Disk Access.",
    "2. Add your terminal application (the + button, or drag it in) and turn it on.",
    "3. Quit the terminal, open it again and start anpan-os again.",
    "If anpan-os also runs as the installed service, that is a separate entry in the same list.",
  ].join("\n");
}

/**
 * The same advice for `anpan-os --doctor` run from a terminal. macOS attributes that process
 * to the terminal application, so it is the terminal that needs the grant (and a restart),
 * not the anpan-os program; the service has its own entry, which the web System Doctor shows.
 */
export function terminalFullDiskAccessHint(): string {
  return [
    "To fix it for this terminal:",
    "1. Open System Settings → Privacy & Security → Full Disk Access.",
    "2. Add your terminal application (the + button, or drag it in) and turn it on.",
    "3. Quit the terminal and open it again.",
    "The service has its own entry: the System Doctor in the web UI shows whether it has access.",
  ].join("\n");
}

/** Opens the privacy database for reading and lets go again; throws the errno on refusal. */
async function openTccDb(): Promise<void> {
  const handle = await open(TCC_DB, "r");
  await handle.close();
}

/**
 * Whether this process has Full Disk Access.
 *
 * EPERM from the probe means the grant is missing: that is macOS's privacy protection. EACCES
 * is the file's ordinary permission bits, which an unprivileged process meets with or without
 * the grant, and a missing file or any other error proves nothing either, so those are
 * "unknown" and callers say nothing rather than warn on a guess.
 *
 * Why EPERM is the answer for a missing grant, and not EACCES: the database is world-readable
 * (-rw-r--r-- root:wheel, seen on a Mac mini), so the mode bits never refuse it and the only
 * thing that can is the privacy protection, which answers EPERM. The daemon is root, which
 * the mode bits do not stop at all. Not re-checked on every macOS release: if one ever
 * answered EACCES here, the status would read "unknown" and nothing would be said, which is
 * the safe way to be wrong.
 */
export async function fullDiskAccessStatus(
  platform: NodeJS.Platform = host.platform,
  probe: () => Promise<void> = () => probes.tcc(),
): Promise<FullDiskAccess> {
  if (platform !== "darwin") return "not-applicable";
  try {
    await probe();
    return "granted";
  } catch (err) {
    const code = errnoOf(err);
    return code === "EPERM" ? "denied" : "unknown";
  }
}
