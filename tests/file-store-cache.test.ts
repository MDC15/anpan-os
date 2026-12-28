import { test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import type { FileEntry } from "../src/public/app/pages/files/types";
import type { BatchItemResult } from "../src/lib/rename-batch";

/**
 * Going back to a folder opened before shows its listing at once, from the listing cache,
 * and reads it again in the background. These drive the real store with the network
 * replaced, holding answers in flight to see what is on screen meanwhile.
 */

const contents = new Map<string, FileEntry[]>();
const gates = new Map<string, Promise<void>>();
/** Per folder, what each of its next listings does in turn: held until its gate opens, or (null) answered at once. */
const queued = new Map<string, (Promise<void> | null)[]>();
/** What the next POST /api/files/rename-batch answers: a status and a body, or "drop" for a lost connection. */
let renameAnswer: { status: number; body: unknown } | "drop" = { status: 200, body: { ok: true } };
let batchAnswer: { status: number; body: unknown } | "drop" = { status: 200, body: { ok: true, results: [] } };
const listCount = new Map<string, number>();
const realFetch = globalThis.fetch;
let pending = 0;

const entry = (dir: string, name: string, isDir = false) =>
  ({ name, path: `${dir}/${name}`, isDir, size: 0, modified: 0, ext: "", mode: "644", uid: 0, gid: 0 }) as FileEntry;

beforeAll(() => {
  globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    pending++;
    try {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      if (url.pathname === "/api/files/list") {
        const path = url.searchParams.get("path") ?? "/";
        listCount.set(path, (listCount.get(path) ?? 0) + 1);
        const snapshot = contents.has(path) ? [...contents.get(path)!] : null;
        const inTurn = queued.get(path)?.shift();
        const gate = inTurn !== undefined ? inTurn : gates.get(path);
        if (inTurn === undefined) gates.delete(path);
        if (gate) await gate;
        if (!snapshot) return Response.json({ error: `No such folder: ${path}` }, { status: 404 });
        return Response.json(snapshot);
      }
      if (url.pathname === "/api/files/rename") {
        // Renamed for real first, as the server would, then the answer may be lost.
        const body = JSON.parse(await req.text()) as { from: string; to: string };
        if (renameAnswer === "drop" || renameAnswer.status === 200) {
          const dir = body.from.slice(0, body.from.lastIndexOf("/")) || "/";
          const list = contents.get(dir);
          if (list) contents.set(dir, list.map(e => e.path === body.from ? entry(dir, body.to.slice(dir.length + 1), e.isDir) : e));
        }
        if (renameAnswer === "drop") throw new TypeError("Failed to fetch");
        return Response.json(renameAnswer.body, { status: renameAnswer.status });
      }
      if (url.pathname === "/api/files/rename-batch") {
        if (batchAnswer === "drop") throw new TypeError("Failed to fetch");
        return Response.json(batchAnswer.body, { status: batchAnswer.status });
      }
      return Response.json({ error: "offline" }, { status: 401 });
    } finally {
      pending--;
    }
  }) as unknown as typeof fetch;
});

beforeEach(async () => {
  const { listingCache } = await import("../src/public/app/pages/files/listing-cache");
  listingCache.clear();
});

afterAll(async () => {
  for (let quiet = 0, end = Date.now() + 3000; quiet < 5 && Date.now() < end; await Bun.sleep(10)) {
    quiet = pending === 0 ? quiet + 1 : 0;
  }
  globalThis.fetch = realFetch;
  const { useFileStore } = await import("../src/public/app/stores/fileStore");
  const { listingCache } = await import("../src/public/app/pages/files/listing-cache");
  useFileStore.setState(useFileStore.getInitialState(), true);
  listingCache.clear();
});

async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(10)) if (cond()) return true;
  return cond();
}

/**
 * The next listings of `path`, in turn: `true` holds one until its releaser is called, `false`
 * answers at once. Returns the releasers of the held ones, in order.
 */
function holdInTurn(path: string, pattern: boolean[]): (() => void)[] {
  const releasers: (() => void)[] = [];
  queued.set(path, pattern.map(hold => {
    if (!hold) return null;
    let open = () => {};
    const gate = new Promise<void>(r => { open = r; });
    releasers.push(() => open());
    return gate;
  }));
  return releasers;
}

function holdNext(path: string): () => void {
  let open = () => {};
  gates.set(path, new Promise<void>(r => { open = r; }));
  return () => open();
}

async function store() {
  const { useFileStore } = await import("../src/public/app/stores/fileStore");
  return { useFileStore, names: () => useFileStore.getState().entries.map(e => e.name) };
}

test("a folder opened before shows at once, then its fresh listing replaces it", async () => {
  const { useFileStore, names } = await store();
  contents.set("/k1", [entry("/k1", "one.txt")]);
  contents.set("/k2", [entry("/k2", "other.txt")]);
  await useFileStore.getState().navigateTo("/k1");
  await useFileStore.getState().navigateTo("/k2");

  // /k1 changed since; its re-read is held, so what shows meanwhile is the cached listing.
  contents.set("/k1", [entry("/k1", "one.txt"), entry("/k1", "two.txt")]);
  const release = holdNext("/k1");
  const result = await useFileStore.getState().loadDirContent("/k1", { navigation: true });
  expect(result).toBe("shown");
  expect(useFileStore.getState().currentPath).toBe("/k1");
  expect(useFileStore.getState().loadingDir).toBe(false);
  expect(names()).toEqual(["one.txt"]);

  release();
  expect(await waitFor(() => names().includes("two.txt"), 1000)).toBe(true);
});

test("the background re-read keeps what is checked and the filter", async () => {
  const { useFileStore } = await store();
  contents.set("/s1", [entry("/s1", "a"), entry("/s1", "b")]);
  contents.set("/s2", []);
  await useFileStore.getState().navigateTo("/s1");
  await useFileStore.getState().navigateTo("/s2");

  const release = holdNext("/s1");
  await useFileStore.getState().loadDirContent("/s1", { navigation: true });
  // Arriving clears the selection and the filter, as any move does; then the user acts.
  expect(useFileStore.getState().selectedPaths.size).toBe(0);
  useFileStore.getState().toggleSelect("/s1/a");
  useFileStore.getState().setFilterQuery("a");
  const before = listCount.get("/s1") ?? 0;
  release();
  expect(await waitFor(() => (listCount.get("/s1") ?? 0) >= before && pending === 0, 1000)).toBe(true);
  await Bun.sleep(20);
  expect([...useFileStore.getState().selectedPaths]).toEqual(["/s1/a"]);
  expect(useFileStore.getState().filterQuery).toBe("a");
});

test("a cached folder that can no longer be read says so", async () => {
  const { useFileStore } = await store();
  contents.set("/g1", [entry("/g1", "x")]);
  contents.set("/g2", []);
  await useFileStore.getState().navigateTo("/g1");
  await useFileStore.getState().navigateTo("/g2");
  contents.delete("/g1");
  useFileStore.setState({ navError: "" });

  await useFileStore.getState().loadDirContent("/g1", { navigation: true });
  expect(await waitFor(() => useFileStore.getState().navError.includes("No such folder"), 1000)).toBe(true);

  // Gone from the cache: opening it again waits for the server, and fails as before.
  useFileStore.setState({ navError: "" });
  await useFileStore.getState().navigateTo("/g2");
  expect(await useFileStore.getState().loadDirContent("/g1", { navigation: true })).toBe("failed");
});

test("a cached folder opened while another is loading wins over it", async () => {
  const { useFileStore } = await store();
  contents.set("/w1", [entry("/w1", "cached")]);
  contents.set("/w2", [entry("/w2", "slow")]);
  await useFileStore.getState().navigateTo("/w1");
  await useFileStore.getState().navigateTo("/w2");
  contents.set("/w3", [entry("/w3", "never")]);

  const release = holdNext("/w3");
  const slow = useFileStore.getState().loadDirContent("/w3", { navigation: true });
  expect(useFileStore.getState().loadingDir).toBe(true);
  await useFileStore.getState().loadDirContent("/w1", { navigation: true });
  expect(useFileStore.getState().loadingDir).toBe(false);
  release();
  expect(await slow).toBe("superseded");
  expect(useFileStore.getState().currentPath).toBe("/w1");
});

test("a rename forgets what was kept inside a renamed folder", async () => {
  const { useFileStore } = await store();
  const { listingCache } = await import("../src/public/app/pages/files/listing-cache");
  contents.set("/r", [entry("/r", "dir", true)]);
  contents.set("/r/dir", [entry("/r/dir", "inner")]);
  contents.set("/r/dir/deep", []);
  await useFileStore.getState().navigateTo("/r/dir/deep");
  await useFileStore.getState().navigateTo("/r/dir");
  await useFileStore.getState().navigateTo("/r");
  expect(listingCache.paths()).toEqual(["/r/dir/deep", "/r/dir", "/r"]);

  const failure = await useFileStore.getState().renameEntry(entry("/r", "dir", true), "moved");
  expect(failure).toBeNull();
  expect(listingCache.paths()).toEqual(["/r"]);
});

test("a rename whose answer is lost re-reads the folder, and says the outcome is not known", async () => {
  const { useFileStore, names } = await store();
  contents.set("/lost", [entry("/lost", "old.txt")]);
  await useFileStore.getState().navigateTo("/lost");
  renameAnswer = "drop";
  try {
    const failure = await useFileStore.getState().renameEntry(entry("/lost", "old.txt"), "new.txt");
    expect(failure).toContain("not known");
  } finally {
    renameAnswer = { status: 200, body: { ok: true } };
  }
  // The rename went through before the answer was lost: the folder shows the new name.
  expect(await waitFor(() => names().includes("new.txt"), 2000)).toBe(true);
});

test("a rename the route refused does not count as unknown", async () => {
  const { useFileStore } = await store();
  contents.set("/taken", [entry("/taken", "a.txt"), entry("/taken", "b.txt")]);
  await useFileStore.getState().navigateTo("/taken");
  renameAnswer = { status: 409, body: { error: '"b.txt" already exists' } };
  try {
    expect(await useFileStore.getState().renameEntry(entry("/taken", "a.txt"), "b.txt")).toBe('"b.txt" already exists');
  } finally {
    renameAnswer = { status: 200, body: { ok: true } };
  }
});

test("a folder opened after one that failed leaves that failure behind, cached or not", async () => {
  const { useFileStore } = await store();
  contents.set("/e1", [entry("/e1", "x")]);
  contents.set("/e2", [entry("/e2", "y")]);
  await useFileStore.getState().navigateTo("/e1");
  expect(await useFileStore.getState().loadDirContent("/nowhere", { navigation: true })).toBe("failed");
  expect(useFileStore.getState().navError).not.toBe("");
  await useFileStore.getState().navigateTo("/e2");
  expect(useFileStore.getState().navError).toBe("");

  expect(await useFileStore.getState().loadDirContent("/nowhere", { navigation: true })).toBe("failed");
  await useFileStore.getState().loadDirContent("/e1", { navigation: true });   // from the cache
  expect(useFileStore.getState().navError).toBe("");
});

test("Home to a configured start folder that is cached but gone falls back to the home folder", async () => {
  const { useFileStore } = await store();
  contents.set("/start", [entry("/start", "s")]);
  contents.set("/home/me", [entry("/home/me", "h")]);
  await useFileStore.getState().navigateTo("/start");
  await useFileStore.getState().navigateTo("/home/me");
  contents.delete("/start");
  useFileStore.setState({
    configLoaded: true, homeLoaded: true, homePath: "/home/me",
    fileBrowserConfig: { startPath: "/start", persistLastPath: false, lastPath: "", bookmarks: [] },
  });

  await useFileStore.getState().goHome();
  expect(useFileStore.getState().currentPath).toBe("/home/me");
  expect(useFileStore.getState().navError).toBe("");
  useFileStore.setState({ fileBrowserConfig: { startPath: "", persistLastPath: false, lastPath: "", bookmarks: [] } });
});

test("a start folder's late failed check does not override a navigation made after it", async () => {
  const { useFileStore } = await store();
  contents.set("/start", [entry("/start", "s")]);
  contents.set("/other", [entry("/other", "o")]);
  contents.set("/home/me", [entry("/home/me", "h")]);
  for (const dir of ["/start", "/other", "/home/me"]) await useFileStore.getState().navigateTo(dir);
  useFileStore.setState({
    configLoaded: true, homeLoaded: true, homePath: "/home/me",
    fileBrowserConfig: { startPath: "/start", persistLastPath: false, lastPath: "", bookmarks: [] },
  });
  // Home's check of the start folder reads it as gone, and is held in flight.
  contents.delete("/start");
  const release = holdNext("/start");
  const home = useFileStore.getState().goHome();
  expect(await waitFor(() => !gates.has("/start"), 2000)).toBe(true);
  // Meanwhile the folder is back, and the user goes elsewhere and back to it.
  contents.set("/start", [entry("/start", "s")]);
  await useFileStore.getState().navigateTo("/other");
  await useFileStore.getState().navigateTo("/start");
  release();
  await home;
  expect(useFileStore.getState().currentPath).toBe("/start");
  useFileStore.setState({ fileBrowserConfig: { startPath: "", persistLastPath: false, lastPath: "", bookmarks: [] } });
});

test("moving to another folder drops the Shift+click anchor", async () => {
  const { useFileStore } = await store();
  contents.set("/n1", [entry("/n1", "a")]);
  contents.set("/n2", [entry("/n2", "b")]);
  await useFileStore.getState().navigateTo("/n1");
  useFileStore.getState().selectOnly("/n1/a");
  expect(useFileStore.getState().selectionAnchor).toBe("/n1/a");
  await useFileStore.getState().navigateTo("/n2");
  expect(useFileStore.getState().selectionAnchor).toBeNull();
});

test("two openings of one folder: a first answer arriving first does not strand the second", async () => {
  const { useFileStore } = await store();
  contents.set("/t1", [entry("/t1", "x")]);
  contents.set("/twice", [entry("/twice", "y")]);
  await useFileStore.getState().navigateTo("/t1");
  const [releaseSecond] = holdInTurn("/twice", [false, true]);
  const first = useFileStore.getState().loadDirContent("/twice", { navigation: true });
  const second = useFileStore.getState().loadDirContent("/twice", { navigation: true });
  expect(await first).toBe("superseded");
  releaseSecond!();
  expect(await second).toBe("shown");
  expect(useFileStore.getState().currentPath).toBe("/twice");
});

test("a revalidation of an earlier visit failing late neither shows its error nor drops the newer listing", async () => {
  const { useFileStore } = await store();
  const { listingCache } = await import("../src/public/app/pages/files/listing-cache");
  contents.set("/rv", [entry("/rv", "a")]);
  contents.set("/rv2", []);
  await useFileStore.getState().navigateTo("/rv");
  await useFileStore.getState().navigateTo("/rv2");
  // The first return to /rv reads it while it is gone; that answer is held.
  contents.delete("/rv");
  const [releaseOld] = holdInTurn("/rv", [true, false]);
  await useFileStore.getState().loadDirContent("/rv", { navigation: true });
  await useFileStore.getState().navigateTo("/rv2");
  // Back again with the folder there: its revalidation succeeds at once.
  contents.set("/rv", [entry("/rv", "a"), entry("/rv", "b")]);
  await useFileStore.getState().loadDirContent("/rv", { navigation: true });
  expect(await waitFor(() => useFileStore.getState().entries.length === 2, 1000)).toBe(true);
  useFileStore.setState({ navError: "" });
  releaseOld!();
  await Bun.sleep(30);
  expect(useFileStore.getState().navError).toBe("");
  expect(listingCache.get("/rv")?.entries.map(e => e.name)).toEqual(["a", "b"]);
});

test("a batch rename that failed part-way hands back the server's report", async () => {
  const { useFileStore } = await store();
  contents.set("/br", [entry("/br", "a"), entry("/br", "b")]);
  await useFileStore.getState().navigateTo("/br");
  const results: BatchItemResult[] = [
    { from: "/br/a", to: "/br/1", status: "renamed", error: "could not be renamed back: permission denied" },
    { from: "/br/b", to: "/br/2", status: "failed", error: '"b" could not be renamed: it is in use' },
  ];
  batchAnswer = { status: 500, body: { error: "stopped", results, rolledBack: false } };
  const outcome = await useFileStore.getState().renameEntries([
    { entry: entry("/br", "a"), newName: "1" }, { entry: entry("/br", "b"), newName: "2" },
  ]);
  expect(outcome).toEqual({ error: "stopped", results, rolledBack: false, unknown: false });

  batchAnswer = { status: 409, body: { error: '"x" already exists' } };
  expect(await useFileStore.getState().renameEntries([{ entry: entry("/br", "a"), newName: "x" }]))
    .toEqual({ error: '"x" already exists', results: [], rolledBack: true, unknown: false });

  // A layer in front of the route (a proxy's 502) answering with an `error` of its own and no
  // report: the batch may have run, so the outcome is unknown, not "nothing renamed".
  batchAnswer = { status: 502, body: { error: "Bad Gateway" } };
  const proxied = await useFileStore.getState().renameEntries([{ entry: entry("/br", "a"), newName: "w" }]);
  expect(proxied).toMatchObject({ unknown: true, rolledBack: false });

  batchAnswer = "drop";
  const lost = await useFileStore.getState().renameEntries([{ entry: entry("/br", "a"), newName: "y" }]);
  expect(lost?.unknown).toBe(true);
  batchAnswer = { status: 200, body: { ok: true, results: [] } };
  expect(await useFileStore.getState().renameEntries([{ entry: entry("/br", "a"), newName: "z" }])).toBeNull();
});

