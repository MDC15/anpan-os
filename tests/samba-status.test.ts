import { test, expect, describe } from "bun:test";
import { shareServiceState } from "../src/lib/providers/shares/service-state";
import type { ServiceState } from "../src/lib/providers/service/types";
import { bootState } from "../src/lib/providers/service/systemd";
import { pgrepArgs } from "../src/lib/providers/service/launchd";
import { sambaStatus } from "../src/public/app/pages/files/samba-status";
import type { ShareBackend } from "../src/public/app/pages/files/types";

/**
 * Whether Samba is installed and running, and the one word the side panel says about it.
 * The service manager is a fake: nothing here asks the machine about its services.
 */

function manager(units: Record<string, Partial<ServiceState>>) {
  const asked: string[] = [];
  return {
    asked,
    state: async (name: string): Promise<ServiceState> => {
      asked.push(name);
      return { active: false, enabled: false, pid: null, ...units[name] };
    },
  };
}

describe("shareServiceState", () => {
  test("without a backend nothing is installed, and no service is asked about", async () => {
    const services = manager({ smbd: { active: true } });
    expect(await shareServiceState(null, services, true))
      .toEqual({ installed: false, active: false, enabled: null });
    expect(services.asked).toEqual([]);
  });

  test("Debian's smbd and Red Hat's smb both count on Linux", async () => {
    for (const unit of ["smbd", "smb"]) {
      expect(await shareServiceState({ id: "samba" }, manager({ [unit]: { active: true, enabled: true } }), true))
        .toEqual({ installed: true, active: true, enabled: true });
    }
  });

  test("installed and switched off", async () => {
    expect(await shareServiceState({ id: "samba" }, manager({}), true))
      .toEqual({ installed: true, active: false, enabled: false });
  });

  test("Homebrew's Samba on macOS: running can be told, starting at boot cannot", async () => {
    const services = manager({ "samba-dot-org-smbd": { active: true, enabled: true } });
    expect(await shareServiceState({ id: "samba" }, services, false))
      .toEqual({ installed: true, active: true, enabled: null });
    expect(services.asked).toEqual(["samba-dot-org-smbd"]);
  });

  test("Apple's running server does not make Homebrew's Samba running", async () => {
    expect((await shareServiceState({ id: "samba" }, manager({ smbd: { active: true } }), false)).active)
      .toBe(false);
  });

  test("starting at boot is unknown when neither unit answered", async () => {
    const silent = manager({ smbd: { enabled: null }, smb: { enabled: null } });
    expect((await shareServiceState({ id: "samba" }, silent, true)).enabled).toBeNull();
    // An old systemd says nothing about the unit this host does not have.
    const debian = manager({ smbd: { enabled: false }, smb: { enabled: null } });
    expect((await shareServiceState({ id: "samba" }, debian, true)).enabled).toBe(false);
  });

  test("Apple's server is the launchd job asked about", async () => {
    expect(await shareServiceState({ id: "apple" }, manager({ smbd: { enabled: true } }), false))
      .toEqual({ installed: true, active: false, enabled: true });
  });
});

describe("reading the service manager", () => {
  test("systemctl saying nothing is no answer, not disabled", () => {
    expect(bootState("enabled\n")).toBe(true);
    expect(bootState("disabled\n")).toBe(false);
    expect(bootState("")).toBeNull();
  });

  test("a name macOS would cut short is matched on the command line", () => {
    expect(pgrepArgs("smbd")).toEqual(["-x", "smbd"]);
    const [flag, pattern] = pgrepArgs("samba-dot-org-smbd");
    expect(flag).toBe("-f");
    const matches = new RegExp(pattern ?? "");
    expect(matches.test("/opt/homebrew/sbin/samba-dot-org-smbd -F")).toBe(true);
    expect(matches.test("/usr/sbin/smbd")).toBe(false);
  });
});

describe("sambaStatus", () => {
  const samba: ShareBackend = {
    provider: "samba", ready: true, detail: "", fixable: false, installed: true, active: true, enabled: true,
    capabilities: { comment: true, browseable: true, masks: true, requiresSetup: true, serviceControl: true },
  };
  const apple: ShareBackend = {
    ...samba, provider: "apple",
    capabilities: { comment: false, browseable: false, masks: false, requiresSetup: false, serviceControl: false },
  };

  test("says what is not yet known, or could not be asked", () => {
    expect(sambaStatus(null, false)).toBe("checking");
    expect(sambaStatus(null, true)).toBe("unknown");
    expect(sambaStatus(samba, true)).toBe("unknown");
  });

  test("tells the states of a Samba host apart", () => {
    expect(sambaStatus(samba, false)).toBe("running");
    expect(sambaStatus({ ...samba, active: false }, false)).toBe("stopped");
    expect(sambaStatus({ ...samba, ready: false }, false)).toBe("not-setup");
    expect(sambaStatus({ ...samba, ready: false, active: false }, false)).toBe("not-setup");
    expect(sambaStatus({ ...samba, provider: null, ready: false, installed: false, active: false }, false)).toBe("not-installed");
  });

  test("Apple's server has no setup step: not ready means stopped", () => {
    expect(sambaStatus(apple, false)).toBe("running");
    expect(sambaStatus({ ...apple, ready: false, active: false }, false)).toBe("stopped");
  });
});
