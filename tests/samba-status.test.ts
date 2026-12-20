import { test, expect, describe } from "bun:test";
import { shareServiceState } from "../src/lib/providers/shares/service-state";
import type { ServiceState } from "../src/lib/providers/service/types";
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
    const services = manager({ smbd: { active: true, enabled: true } });
    expect(await shareServiceState({ id: "samba" }, services, false))
      .toEqual({ installed: true, active: true, enabled: null });
    expect(services.asked).toEqual(["smbd"]);
  });

  test("Apple's server is the launchd job asked about", async () => {
    expect(await shareServiceState({ id: "apple" }, manager({ smbd: { enabled: true } }), false))
      .toEqual({ installed: true, active: false, enabled: true });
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
