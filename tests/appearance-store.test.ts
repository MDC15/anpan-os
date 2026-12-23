import { test, expect, beforeEach, afterEach } from "bun:test";
import { useAppearanceStore } from "../src/public/app/stores/appearanceStore";
import { DEFAULT_APPEARANCE, type Appearance } from "../src/public/app/lib/appearance";

/**
 * The appearance store has two writers: the read made when the session starts (`load`), and the
 * Server settings page, which adopts what its own saves were answered with (`apply`). A read
 * asked for before a save and answered after it is older than the save, and must not put the
 * old values back (in the store, and from there in the browser's saved copy).
 */

const realFetch = globalThis.fetch;
const releases: Array<() => void> = [];
/** What the next reads answer, in the order they were asked for. */
let answers: Array<Record<string, unknown>> = [];
let asked = 0;

const picture = (v: number) => `/api/appearance/wallpaper?v=${v}`;
const answer = (veil: number, v: number): Record<string, unknown> => ({
  wallpaperUrl: picture(v), pages: { home: true, files: true, store: true }, veil, panelOpacity: 80, panelBlur: true, version: v,
});
const state = (veil: number, v: number): Appearance => ({ ...DEFAULT_APPEARANCE, wallpaperUrl: picture(v), veil, version: v });

beforeEach(() => {
  useAppearanceStore.setState({ ...DEFAULT_APPEARANCE });
  releases.length = 0;
  asked = 0;
  answers = [];
  globalThis.fetch = (async (input: RequestInit | Request | URL | string) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
    if (url.pathname !== "/api/appearance") return Response.json({ error: "offline" }, { status: 503 });
    const body = answers[asked++] ?? answer(0, 0);
    await new Promise<void>(resolve => { releases.push(resolve); });
    return Response.json(body);
  }) as unknown as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0)); };

test("a read that answers after a local save does not put the old look back", async () => {
  answers = [answer(10, 1)];
  const loading = useAppearanceStore.getState().load(); // asked for before the save
  await settle();
  useAppearanceStore.getState().apply(state(70, 2));      // the settings page's save
  releases[0]?.();
  await loading;
  expect(useAppearanceStore.getState().veil).toBe(70);
  expect(useAppearanceStore.getState().version).toBe(2);
});

test("a read with no save in between is taken", async () => {
  answers = [answer(10, 1)];
  const loading = useAppearanceStore.getState().load();
  await settle();
  releases[0]?.();
  await loading;
  expect(useAppearanceStore.getState().veil).toBe(10);
  expect(useAppearanceStore.getState().wallpaperUrl).toBe(picture(1));
});

test("a read asked for after a save is taken", async () => {
  useAppearanceStore.getState().apply(state(70, 2));
  answers = [answer(30, 3)];
  const loading = useAppearanceStore.getState().load();
  await settle();
  releases[0]?.();
  await loading;
  expect(useAppearanceStore.getState().veil).toBe(30);
});

test("of two reads in flight, the one asked for last wins, whichever answers last", async () => {
  answers = [answer(10, 1), answer(20, 2)];
  const first = useAppearanceStore.getState().load();
  const second = useAppearanceStore.getState().load();
  await settle();
  releases[1]?.();
  await second;
  releases[0]?.();
  await first;
  expect(useAppearanceStore.getState().veil).toBe(20);
});

test("a restored backup's lower version is taken: reads are ordered by when they were asked, not by version", async () => {
  useAppearanceStore.getState().apply(state(70, 900));
  answers = [answer(15, 3)];
  const loading = useAppearanceStore.getState().load();
  await settle();
  releases[0]?.();
  await loading;
  expect(useAppearanceStore.getState().veil).toBe(15);
});

test("an answer that is not an object, or a failed read, leaves what is shown", async () => {
  useAppearanceStore.getState().apply(state(70, 2));
  answers = [[] as unknown as Record<string, unknown>];
  const loading = useAppearanceStore.getState().load();
  await settle();
  releases[0]?.();
  await loading;
  expect(useAppearanceStore.getState().veil).toBe(70);

  globalThis.fetch = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
  await useAppearanceStore.getState().load();
  expect(useAppearanceStore.getState().veil).toBe(70);
});

test("a 401 (not signed in) answer is not taken as an appearance", async () => {
  useAppearanceStore.getState().apply(state(70, 2));
  globalThis.fetch = (async () => Response.json("Unauthorized", { status: 401 })) as unknown as typeof fetch;
  await useAppearanceStore.getState().load();
  expect(useAppearanceStore.getState().veil).toBe(70);
  expect(useAppearanceStore.getState().wallpaperUrl).toBe(picture(2));
});
