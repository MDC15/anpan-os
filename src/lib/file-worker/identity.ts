/**
 * Who a file worker runs as, and the checks that it really does.
 *
 * The server looks the folder owner's groups up with `id` (which goes through NSS, so LDAP
 * and other directory users are found as well as /etc/group ones). The worker checks its
 * own credentials against that before it touches a file, and refuses to work otherwise:
 * whatever way the identity was set, a worker that is not exactly who it was meant to be,
 * or could become root again, does nothing.
 */
import { readdir } from "node:fs/promises";
import type { Identity } from "./protocol";

import { SYSTEM_PATH } from "../platform";

export { SYSTEM_PATH };

/** This process's own identity. */
export function currentIdentity(): Identity {
  return { uid: process.getuid!(), gid: process.getgid!(), groups: process.getgroups!(), name: null };
}

/** `id` with `args`, its output trimmed, or null when it fails (an unknown user). */
async function runId(args: string[]): Promise<string | null> {
  const bin = Bun.which("id", { PATH: SYSTEM_PATH });
  if (!bin) throw new Error("The id command is not installed; it is needed to look up a folder owner's groups");
  const proc = Bun.spawn([bin, ...args], { env: { PATH: SYSTEM_PATH, LC_ALL: "C" }, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return code === 0 ? out.trim() : null;
}

/** Whitespace-separated numeric ids, or null when the text is anything else. */
function parseIds(text: string | null): number[] | null {
  if (text === null || !/^\d+(\s+\d+)*$/.test(text)) return null;
  return text.split(/\s+/).map(Number);
}

/**
 * The identity of the user `uid`: its primary group and supplementary groups as the
 * account database gives them.
 *
 * A uid with no account (files made inside a container, or by a removed user) is run as
 * that uid with `folderGid`, the group of the folder it owns, and no other group: the
 * kernel's checks then work as well as for any user. The folder's group is a guess at what
 * the owner may use, not proof of it, and it is taken on the strength of who can make it so:
 * only root, or a user in that group, can give a folder a group (as in a container whose
 * processes run as an arbitrary uid with group 0), so it reflects what the system's owner
 * set up. The name `id` returns is checked to lead back to `uid`, since a name made of
 * digits could otherwise be taken for another account's uid.
 */
export async function lookupIdentity(uid: number, folderGid: number): Promise<Identity> {
  const unknown: Identity = { uid, gid: folderGid, groups: [], name: null };
  const name = await runId(["-nu", String(uid)]);
  if (!name || /\s/.test(name)) return unknown;
  const [uidOf, gidOf, groupsOf] = await Promise.all([runId(["-u", name]), runId(["-g", name]), runId(["-G", name])]);
  const gid = parseIds(gidOf);
  const groups = parseIds(groupsOf);
  if (parseIds(uidOf)?.[0] !== uid || !gid || gid.length !== 1 || !groups) return unknown;
  return { uid, gid: gid[0]!, groups: [...new Set(groups)], name };
}

/**
 * Become `who`, from root: groups first, then the group, then the user, the only order in
 * which each step is still allowed. Used on macOS, where a process's credentials are the
 * whole process's (not a thread's, as on Linux), so one call changes every thread at once.
 */
export function dropTo(who: Identity): void {
  // In Node's API and Bun's runtime, but not in Bun's types.
  const { initgroups } = process as NodeJS.Process & { initgroups?: (user: string, extraGroup: number) => void };
  if (who.name !== null && initgroups) initgroups(who.name, who.gid);
  else process.setgroups!([who.gid]);
  process.setgid!(who.gid);
  process.setuid!(who.uid);
}

/** The ids on a /proc status line ("Uid:\t1000\t1000\t1000\t1000"), or null. */
function statusIds(status: string, key: string): number[] | null {
  const line = new RegExp(`^${key}:(.*)$`, "m").exec(status);
  if (!line) return null;
  const text = line[1]!.trim();
  return text === "" ? [] : parseIds(text);
}

/** Whether every group in `actual` is `who`'s primary group or one of its groups. */
function groupsAllowed(actual: readonly number[], who: Identity): boolean {
  const allowed = new Set([who.gid, ...who.groups]);
  return actual.every(g => allowed.has(g));
}

/**
 * Why this process is not exactly `who`, or null when it is.
 *
 * Real and effective ids must be `who`'s, and every supplementary group one `who` has
 * (fewer is fine: macOS takes at most 16). A worker meant to be someone other than root
 * must also be unable to become root again, which is tried. On Linux, where credentials
 * belong to each thread, every thread's are read from /proc, as are its capabilities.
 */
export async function identityProblem(who: Identity): Promise<string | null> {
  const ids = [process.getuid!(), process.geteuid!(), process.getgid!(), process.getegid!()];
  if (ids[0] !== who.uid || ids[1] !== who.uid) return `running as uid ${ids[0]}/${ids[1]}, not ${who.uid}`;
  if (ids[2] !== who.gid || ids[3] !== who.gid) return `running as gid ${ids[2]}/${ids[3]}, not ${who.gid}`;
  if (!groupsAllowed(process.getgroups!(), who)) return "holding groups the folder's owner is not in";

  if (who.uid !== 0) {
    let regained = false;
    try {
      process.setuid!(0);
      regained = true;
    } catch {
      // EPERM: as it must be.
    }
    if (regained) return "able to become root again";
  }

  if (process.platform === "linux") {
    let tasks: string[];
    try {
      tasks = await readdir("/proc/self/task");
    } catch {
      return "unable to read its threads' credentials from /proc";
    }
    for (const task of tasks) {
      const status = await Bun.file(`/proc/self/task/${task}/status`).text().catch(() => null);
      // A thread that ended since the listing has no status left to check.
      if (status === null) continue;
      const uids = statusIds(status, "Uid");
      const gids = statusIds(status, "Gid");
      const groups = statusIds(status, "Groups");
      if (!uids?.every(id => id === who.uid) || !gids?.every(id => id === who.gid)) return `thread ${task} has other ids`;
      if (!groups || !groupsAllowed(groups, who)) return `thread ${task} holds other groups`;
      if (who.uid !== 0) {
        const caps = ["CapPrm", "CapEff"].map(key => new RegExp(`^${key}:\\s*([0-9a-f]+)$`, "m").exec(status)?.[1]);
        if (caps.some(cap => cap === undefined || /[1-9a-f]/.test(cap))) return `thread ${task} holds capabilities`;
      }
    }
  }
  return null;
}
