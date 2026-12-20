import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { useFileStore, type NewShare } from "../src/public/app/stores/fileStore";

/**
 * The store's Samba actions with the network replaced. The store is shared with every other
 * test file in the process, so each test starts from its initial state.
 */

/** Every request made, as "METHOD /path". */
const calls: string[] = [];
/** How the server answers each "METHOD /path"; anything else is a plain success. */
let replies: Record<string, () => Response> = {};

const realFetch = globalThis.fetch;

const share = { name: "media", path: "/srv/media", comment: "", readOnly: false, guestOk: true };
const added: NewShare = share;
const status = {
  provider: "samba", providerName: "Samba", present: true, ready: true, detail: "included", fixable: false,
  installed: true, active: true, enabled: false,
};

beforeEach(() => {
  calls.length = 0;
  replies = { "GET /api/samba/all-shares": () => Response.json([{ ...share, browseable: true, source: "anpan" }]) };
  useFileStore.setState(useFileStore.getInitialState(), true);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const key = `${request.method} ${new URL(request.url).pathname}`;
    calls.push(key);
    return replies[key]?.() ?? Response.json({ ok: true });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("status", () => {
  test("keeps what the server says about the service", async () => {
    replies["GET /api/samba/setup-status"] = () => Response.json(status);
    await useFileStore.getState().checkSambaSetup();
    const state = useFileStore.getState();
    expect(state.sambaSetupPresent).toBe(true);
    expect(state.sambaStatusFailed).toBe(false);
    expect(state.sambaBackend).toMatchObject({ installed: true, active: true, enabled: false });
  });

  test("a failed check is not read as 'not set up'", async () => {
    replies["GET /api/samba/setup-status"] = () => Response.json(status);
    await useFileStore.getState().checkSambaSetup();
    replies["GET /api/samba/setup-status"] = () => Response.json({ error: "boom" }, { status: 500 });
    await useFileStore.getState().checkSambaSetup();
    expect(useFileStore.getState().sambaStatusFailed).toBe(true);
    expect(useFileStore.getState().sambaSetupPresent).toBe(true);
  });

  test("a share list that cannot be read says why, and is not taken for an empty one", async () => {
    await useFileStore.getState().loadShares();
    replies["GET /api/samba/all-shares"] = () => Response.json({ error: "conf unreadable" }, { status: 500 });
    await useFileStore.getState().loadShares();
    expect(useFileStore.getState().sharesError).toBe("conf unreadable");
    expect(useFileStore.getState().shares).toHaveLength(1);
  });
});

describe("changes", () => {
  test("adding reads the list again", async () => {
    expect(await useFileStore.getState().addShare(added)).toBe(true);
    expect(calls).toEqual(["POST /api/samba/shares", "GET /api/samba/all-shares"]);
    expect(useFileStore.getState().shares.map(s => s.name)).toEqual(["media"]);
  });

  test("a share added while the list cannot be read is still added", async () => {
    replies["GET /api/samba/all-shares"] = () => Response.json({ error: "no list" }, { status: 500 });
    expect(await useFileStore.getState().addShare(added)).toBe(true);
    expect(useFileStore.getState().sambaError).toBe("");
  });

  test("a refusal is kept with the server's reason, and a later success clears it", async () => {
    replies["DELETE /api/samba/shares/media"] = () => Response.json({ error: "Share not found" }, { status: 404 });
    expect(await useFileStore.getState().removeShare("media")).toBe(false);
    expect(useFileStore.getState().sambaError).toBe("Share not found");
    delete replies["DELETE /api/samba/shares/media"];
    expect(await useFileStore.getState().removeShare("media")).toBe(true);
    expect(useFileStore.getState().sambaError).toBe("");
  });

  test("a refusal without a message of ours is not a success", async () => {
    replies["POST /api/samba/reload"] = () => new Response("Bad Gateway", { status: 502 });
    expect(await useFileStore.getState().reloadSmbd()).toBe(false);
    expect(useFileStore.getState().sambaError).toBe("Reload failed");
    expect(useFileStore.getState().reloadingSmbd).toBe(false);
  });

  test("a refused patch leaves smb.conf marked unpatched, with the reason", async () => {
    useFileStore.setState({ sambaSetupPresent: false });
    replies["POST /api/samba/setup"] = () => Response.json({ error: "Could not write smb.conf" }, { status: 403 });
    expect(await useFileStore.getState().doSambaSetup()).toBe(false);
    expect(useFileStore.getState().sambaSetupPresent).toBe(false);
    expect(useFileStore.getState().sambaError).toBe("Could not write smb.conf");
  });
});
