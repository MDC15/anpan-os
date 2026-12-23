import { test, expect, beforeEach, afterEach } from "bun:test";
import { useBrandingStore } from "../src/public/app/stores/brandingStore";
import { DEFAULT_BRANDING } from "../src/public/app/lib/branding";

/**
 * The branding store has two writers: the startup read of the public branding (`load`), and the
 * Server settings page, which adopts what its own saves were answered with (`apply`). A read
 * that was asked for before a save and answers after it is older than the save, and must not
 * put the old values back (in the store, and from there in the browser's saved copy).
 */

const realFetch = globalThis.fetch;
let release: (() => void) | null = null;
/** What the next public read answers, and whether it waits for `release`. */
let answer = { title: "old", logoUrl: null as string | null, backgroundUrl: null as string | null, cardOpacity: 100, cardBlur: false };

beforeEach(() => {
  useBrandingStore.setState({ ...DEFAULT_BRANDING });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
    if (url.pathname !== "/api/branding") return Response.json({ error: "offline" }, { status: 503 });
    const body = { ...answer };
    await new Promise<void>(resolve => { release = resolve; });
    return Response.json(body);
  }) as unknown as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; release = null; });

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0)); };

test("a public read that answers after a local save does not put the old title back", async () => {
  const loading = useBrandingStore.getState().load(); // asked for with the old title in the database
  await settle();
  useBrandingStore.getState().apply({ ...DEFAULT_BRANDING, title: "saved" }); // the settings page's save
  release?.();
  await loading;
  expect(useBrandingStore.getState().title).toBe("saved");
});

test("a public read with no save in between is taken as before", async () => {
  const loading = useBrandingStore.getState().load();
  await settle();
  release?.();
  await loading;
  expect(useBrandingStore.getState().title).toBe("old");
});

test("a read asked for after a save is taken", async () => {
  useBrandingStore.getState().apply({ ...DEFAULT_BRANDING, title: "saved" });
  answer = { ...answer, title: "newer" };
  const loading = useBrandingStore.getState().load();
  await settle();
  release?.();
  await loading;
  expect(useBrandingStore.getState().title).toBe("newer");
  answer = { ...answer, title: "old" };
});

test("of two public reads in flight, the one asked for last wins, whichever answers last", async () => {
  // Each read is answered by its own call to the fake, in the order they were asked for.
  const held: Array<{ title: string; go: () => void }> = [];
  const titles = ["first", "second"];
  let asked = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
    if (url.pathname !== "/api/branding") return Response.json({ error: "offline" }, { status: 503 });
    const title = titles[asked++]!;
    await new Promise<void>(resolve => held.push({ title, go: resolve }));
    return Response.json({ title, logoUrl: null, backgroundUrl: null, cardOpacity: 100, cardBlur: false });
  }) as unknown as typeof fetch;

  const a = useBrandingStore.getState().load();
  const b = useBrandingStore.getState().load();
  await settle();
  expect(held.map(h => h.title)).toEqual(["first", "second"]);
  held[1]!.go(); // the later read answers first,
  await b;
  held[0]!.go(); // and the earlier one after it, with older state
  await a;
  expect(useBrandingStore.getState().title).toBe("second");
});

test("the earlier read answering first is simply replaced by the later one", async () => {
  const held: Array<{ go: () => void }> = [];
  const titles = ["first", "second"];
  let asked = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
    if (url.pathname !== "/api/branding") return Response.json({ error: "offline" }, { status: 503 });
    const title = titles[asked++]!;
    await new Promise<void>(resolve => held.push({ go: resolve }));
    return Response.json({ title, logoUrl: null, backgroundUrl: null, cardOpacity: 100, cardBlur: false });
  }) as unknown as typeof fetch;

  const a = useBrandingStore.getState().load();
  const b = useBrandingStore.getState().load();
  await settle();
  held[0]!.go();
  await a;
  expect(useBrandingStore.getState().title).toBe("first");
  held[1]!.go();
  await b;
  expect(useBrandingStore.getState().title).toBe("second");
});
