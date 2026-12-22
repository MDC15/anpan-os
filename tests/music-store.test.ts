import { test, expect, beforeEach, afterEach, afterAll } from "bun:test";
import { artUrl, attachAudioEngine, useMusicStore } from "../src/public/app/stores/musicStore";
import type { AudioEngine } from "../src/public/app/stores/musicStore";
import { currentTrack } from "../src/public/app/lib/music-queue";
import { useToastStore } from "../src/public/app/stores/toastStore";

/**
 * The Music Player's store, driven with the network and the <audio> element replaced: what
 * a temporary playlist is, what Play Next and Add to Queue do to it, saving it, and resuming
 * from localStorage.
 *
 * The store is one per process, shared with every test file `bun test` runs in it, so each
 * test starts from its initial state with its own fakes, and puts fetch back at the end.
 */

/** What the fake engine was told, in order. */
let calls: string[] = [];
const fakeEngine: AudioEngine = {
  load: (src, at, autoplay) => { calls.push(`load ${decodeURIComponent(src.split("path=")[1]!.split("&")[0]!)} @${at}${autoplay ? " play" : ""}`); },
  play: () => { calls.push("play"); },
  pause: () => { calls.push("pause"); },
  seek: s => { calls.push(`seek ${s}`); },
  setVolume: (v, m) => { calls.push(`volume ${v}${m ? " muted" : ""}`); },
  stop: () => { calls.push("stop"); },
};

/** Requests the fake fetch saw, as "METHOD /path". */
let requests: { method: string; path: string; body: unknown }[] = [];
let routes: Record<string, (body: unknown, url: URL) => Response> = {};
const realFetch = globalThis.fetch;
const realStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const stored = new Map<string, string>();

beforeEach(() => {
  calls = [];
  requests = [];
  routes = {};
  stored.clear();
  useMusicStore.setState(useMusicStore.getInitialState(), true);
  useToastStore.setState(useToastStore.getInitialState(), true);
  attachAudioEngine(fakeEngine);
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => { stored.set(k, v); },
      removeItem: (k: string) => { stored.delete(k); },
    },
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    // The stream check asks for a relative URL, as the page would.
    const req = input instanceof Request ? input : new Request(new URL(String(input), "http://localhost"), init);
    const url = new URL(req.url);
    const text = await req.text();
    const body = text ? JSON.parse(text) : undefined;
    requests.push({ method: req.method, path: url.pathname, body });
    const handler = routes[`${req.method} ${url.pathname}`];
    // Tags are asked for whenever a track loads; an empty answer is enough here.
    if (!handler && url.pathname === "/api/files/audio-meta") return Response.json({ error: "none" }, { status: 422 });
    return handler ? handler(body, url) : Response.json({ error: "offline" }, { status: 503 });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  attachAudioEngine(null);
});

afterAll(() => {
  if (realStorage) Object.defineProperty(globalThis, "localStorage", realStorage);
  else delete (globalThis as { localStorage?: Storage }).localStorage;
  useMusicStore.setState(useMusicStore.getInitialState(), true);
  useToastStore.setState(useToastStore.getInitialState(), true);
});

const store = () => useMusicStore.getState();
const paths = () => store().queue.tracks.map(t => t.path);
const now = () => currentTrack(store().queue)?.path ?? null;

test("opening files makes a temporary playlist and plays the first", () => {
  store().openFiles(["/m/a.mp3", "/m/b.mp3"]);
  expect(paths()).toEqual(["/m/a.mp3", "/m/b.mp3"]);
  expect(store().source).toEqual({ kind: "temp", name: null });
  expect(now()).toBe("/m/a.mp3");
  expect(calls).toEqual(["load /m/a.mp3 @0 play"]);
});

test("opening other files replaces the temporary playlist entirely", () => {
  store().openFiles(["/m/a.mp3", "/m/b.mp3"]);
  store().playNext(["/m/x.mp3"]);
  store().openFiles(["/m/c.mp3"]);
  expect(paths()).toEqual(["/m/c.mp3"]);
  expect(store().source).toEqual({ kind: "temp", name: null });
});

test("Play Next goes after the current track; Add to Queue at the end; neither interrupts", () => {
  store().openFiles(["/m/a.mp3", "/m/b.mp3"]);
  calls = [];
  store().addToQueue(["/m/z.mp3"]);
  store().playNext(["/m/x.mp3"]);
  expect(paths()).toEqual(["/m/a.mp3", "/m/x.mp3", "/m/b.mp3", "/m/z.mp3"]);
  expect(now()).toBe("/m/a.mp3");
  expect(calls).toEqual([]);
});

test("Add to Queue with nothing queued starts a temporary playlist, paused", () => {
  store().addToQueue(["/m/a.mp3", "/m/b.mp3"]);
  expect(store().source).toEqual({ kind: "temp", name: null });
  expect(now()).toBe("/m/a.mp3");
  expect(calls).toEqual(["load /m/a.mp3 @0"]);
});

test("a track ending moves on; the queue's end goes back to its start, paused; repeat one replays", () => {
  store().openFiles(["/m/a.mp3", "/m/b.mp3"]);
  store().onPlaying(true);
  store().onEnded();
  expect(now()).toBe("/m/b.mp3");
  store().onEnded();
  expect(now()).toBe("/m/a.mp3");
  expect(calls.at(-1)).toBe("load /m/a.mp3 @0");
  expect(store().playing).toBe(false);

  store().cycleRepeat(); // all
  store().cycleRepeat(); // one
  calls = [];
  store().onEnded();
  expect(now()).toBe("/m/a.mp3");
  expect(calls).toEqual(["seek 0", "play"]);
});

test("a track that cannot play is marked and skipped while playing", async () => {
  routes["GET /api/files/download"] = () => Response.json({ error: "Not found" }, { status: 404 });
  store().openFiles(["/m/gone.mp3", "/m/b.mp3"]);
  await store().onError();
  expect(store().queue.tracks[0]!.unavailable).toBe(true);
  expect(now()).toBe("/m/b.mp3");
  expect(calls.at(-1)).toBe("load /m/b.mp3 @0 play");
  // Next passes over it, with repeat all as without.
  store().cycleRepeat();
  store().next();
  expect(now()).toBe("/m/b.mp3");
});

test("a track that fails while it is playing is skipped; one that fails while paused is not", async () => {
  routes["GET /api/files/download"] = () => Response.json({ error: "Not found" }, { status: 404 });
  store().openFiles(["/m/gone.mp3", "/m/b.mp3"]);
  store().onPlaying(true); // started: no autoplay is pending any more
  await store().onError();
  expect(now()).toBe("/m/b.mp3");

  store().openFiles(["/m/gone.mp3", "/m/b.mp3"]);
  store().onPlaying(true);
  store().pause();
  store().onPlaying(false);
  calls = [];
  await store().onError();
  expect(store().queue.tracks[0]!.unavailable).toBe(true);
  expect(now()).toBe("/m/gone.mp3");
  expect(calls).toEqual([]);
});

test("pausing while a failed track is being checked keeps it paused", async () => {
  routes["GET /api/files/download"] = () => Response.json({ error: "Not found" }, { status: 404 });
  store().openFiles(["/m/gone.mp3", "/m/b.mp3"]);
  const failing = store().onError();
  store().pause();
  await failing;
  expect(store().queue.tracks[0]!.unavailable).toBe(true);
  expect(now()).toBe("/m/gone.mp3");
  expect(calls.some(c => c.startsWith("load /m/b.mp3"))).toBe(false);
});

test("an ended session or a lost connection pauses, marking nothing", async () => {
  routes["GET /api/files/download"] = () => Response.json({ error: "Unauthorized" }, { status: 401 });
  store().openFiles(["/m/a.mp3", "/m/b.mp3"]);
  await store().onError();
  expect(store().queue.tracks.some(t => t.unavailable)).toBe(false);
  expect(now()).toBe("/m/a.mp3");

  globalThis.fetch = (async () => { throw new TypeError("offline"); }) as unknown as typeof fetch;
  await store().onError();
  expect(store().queue.tracks.some(t => t.unavailable)).toBe(false);
  expect(now()).toBe("/m/a.mp3");
});

test("previous restarts a track past its first seconds, else goes back", () => {
  store().openFiles(["/m/a.mp3", "/m/b.mp3"], 1);
  store().onTime(10, 200);
  store().previous();
  expect(now()).toBe("/m/b.mp3");
  expect(calls.at(-1)).toBe("seek 0");
  store().onTime(1, 200);
  store().previous();
  expect(now()).toBe("/m/a.mp3");
});

test("Save as playlist turns the temporary playlist into a saved one", async () => {
  routes["POST /api/music/playlists"] = body =>
    Response.json({ id: 7, name: (body as { name: string }).name, trackCount: 2, createdAt: "", updatedAt: "", tracks: [] }, { status: 201 });
  routes["GET /api/music/playlists"] = () => Response.json({ playlists: [] });
  store().openFiles(["/m/a.mp3", "/m/b.mp3"]);
  expect(await store().saveQueueAs("Mix")).toBeNull();
  expect(requests.find(r => r.method === "POST")?.body).toEqual({ name: "Mix", paths: ["/m/a.mp3", "/m/b.mp3"] });
  expect(store().source).toEqual({ kind: "playlist", id: 7, name: "Mix" });

  // Changing the queue now marks it as differing from the saved playlist, not the playlist itself.
  store().addToQueue(["/m/c.mp3"]);
  expect(store().modified).toBe(true);
  expect(requests.filter(r => r.method === "PATCH")).toEqual([]);
});

test("a name already taken comes back as the server's message", async () => {
  routes["POST /api/music/playlists"] = () => Response.json({ error: 'A playlist named "Mix" already exists' }, { status: 409 });
  store().openFiles(["/m/a.mp3"]);
  expect(await store().saveQueueAs("Mix")).toBe('A playlist named "Mix" already exists');
  expect(store().source?.kind).toBe("temp");
});

test("a saved playlist opens with its unavailable tracks marked, starting at a playable one", async () => {
  routes["GET /api/music/playlists/3"] = () => Response.json({
    id: 3, name: "Old", trackCount: 2, createdAt: "", updatedAt: "",
    tracks: [{ path: "/m/gone.mp3", available: false }, { path: "/m/b.mp3", available: true }],
  });
  await store().openPlaylist(3);
  expect(store().source).toEqual({ kind: "playlist", id: 3, name: "Old" });
  expect(store().queue.tracks[0]!.unavailable).toBe(true);
  expect(now()).toBe("/m/b.mp3");
});

test("an .m3u opens as a temporary playlist named after the file", async () => {
  routes["GET /api/music/m3u"] = () => Response.json({
    name: "road", tracks: [{ path: "/m/a.mp3", title: "A", available: true }],
  });
  await store().openM3u("/m/road.m3u");
  expect(store().source).toEqual({ kind: "temp", name: "road" });
  expect(store().queue.tracks[0]).toEqual({ path: "/m/a.mp3", title: "A" });
});

test("Play folder queues the folder's audio files by name, numbers in order", async () => {
  routes["GET /api/files/list"] = () => Response.json([
    { name: "10 Ten.mp3", path: "/m/10 Ten.mp3", isDir: false },
    { name: "cover.jpg", path: "/m/cover.jpg", isDir: false },
    { name: "2 Two.flac", path: "/m/2 Two.flac", isDir: false },
    { name: "Sub", path: "/m/Sub", isDir: true },
  ]);
  await store().playFolder("/m");
  expect(paths()).toEqual(["/m/2 Two.flac", "/m/10 Ten.mp3"]);
});

test("the queue is kept per user and restored paused where it was", () => {
  store().restore("alice");
  store().openFiles(["/m/a.mp3", "/m/b.mp3"], 1);
  store().onTime(42, 180);
  store().cycleRepeat();
  store().persist();

  useMusicStore.setState(useMusicStore.getInitialState(), true);
  calls = [];
  store().restore("bob");
  expect(paths()).toEqual([]);

  useMusicStore.setState(useMusicStore.getInitialState(), true);
  calls = [];
  store().restore("alice");
  expect(paths()).toEqual(["/m/a.mp3", "/m/b.mp3"]);
  expect(now()).toBe("/m/b.mp3");
  expect(store().repeat).toBe("all");
  expect(calls).toContain("load /m/b.mp3 @42");
  expect(calls.some(c => c.endsWith("play"))).toBe(false);
});

test("a damaged saved state is ignored", () => {
  stored.set("anpan.music.v1:alice", JSON.stringify({ queue: { tracks: [{ path: "/a" }], order: [3], cursor: 0 } }));
  store().restore("alice");
  expect(paths()).toEqual([]);
});

test("clearing the queue stops playback and forgets the temporary playlist", () => {
  store().openFiles(["/m/a.mp3"]);
  store().clearQueue();
  expect(paths()).toEqual([]);
  expect(store().source).toBeNull();
  expect(calls.at(-1)).toBe("stop");
});

test("a save does not mark the queue saved if it changed while the request was out", async () => {
  routes["POST /api/music/playlists"] = body =>
    Response.json({ id: 7, name: (body as { name: string }).name, trackCount: 1, createdAt: "", updatedAt: "", tracks: [] }, { status: 201 });
  routes["GET /api/music/playlists"] = () => Response.json({ playlists: [] });
  store().openFiles(["/m/a.mp3"]);
  const saving = store().saveQueueAs("Mix");
  store().addToQueue(["/m/b.mp3"]);
  await saving;
  expect(requests.find(r => r.method === "POST")?.body).toEqual({ name: "Mix", paths: ["/m/a.mp3"] });
  expect(paths()).toEqual(["/m/a.mp3", "/m/b.mp3"]);
  expect(store().source?.kind).toBe("temp");

  // Saving back to a playlist: the same, the edit stays unsaved.
  routes["PATCH /api/music/playlists/9"] = body => Response.json({ id: 9, name: "Old", trackCount: 1, createdAt: "", updatedAt: "", tracks: [], ...(body as object) });
  useMusicStore.setState({ source: { kind: "playlist", id: 9, name: "Old" }, modified: true });
  const back = store().saveQueueToSource();
  store().addToQueue(["/m/c.mp3"]);
  await back;
  expect(store().modified).toBe(true);
});

test("answers that arrive after signing out are not applied to the next user", async () => {
  routes["GET /api/music/playlists"] = () => Response.json({ playlists: [{ id: 1, name: "Alice's", trackCount: 1, createdAt: "", updatedAt: "" }] });
  routes["GET /api/music/playlists/3"] = () => Response.json({
    id: 3, name: "Alice's", trackCount: 1, createdAt: "", updatedAt: "", tracks: [{ path: "/m/a.mp3", available: true }],
  });
  store().restore("alice");
  const loading = store().loadPlaylists();
  const opening = store().openPlaylist(3);
  store().reset();
  store().restore("bob");
  await Promise.all([loading, opening]);
  expect(store().playlists).toEqual([]);
  expect(paths()).toEqual([]);
  expect(store().source).toBeNull();
});

test("an open that is slow does not replace what was opened after it", async () => {
  routes["GET /api/music/playlists/3"] = () => Response.json({
    id: 3, name: "Slow", trackCount: 1, createdAt: "", updatedAt: "", tracks: [{ path: "/m/old.mp3", available: true }],
  });
  const slow = store().openPlaylist(3);
  store().openFiles(["/m/new.mp3"]);
  await slow;
  expect(paths()).toEqual(["/m/new.mp3"]);
  expect(store().source).toEqual({ kind: "temp", name: null });
});

test("a save does not claim a queue that was opened anew meanwhile, even with the same tracks", async () => {
  routes["POST /api/music/playlists"] = body =>
    Response.json({ id: 7, name: (body as { name: string }).name, trackCount: 1, createdAt: "", updatedAt: "", tracks: [] }, { status: 201 });
  routes["GET /api/music/playlists"] = () => Response.json({ playlists: [] });
  store().openFiles(["/m/a.mp3"]);
  const saving = store().saveQueueAs("Mix");
  store().openFiles(["/m/a.mp3"]);
  await saving;
  expect(store().source).toEqual({ kind: "temp", name: null });

  useMusicStore.setState({ source: { kind: "playlist", id: 9, name: "Old" }, modified: true });
  routes["PATCH /api/music/playlists/9"] = () => Response.json({ id: 9, name: "Old", trackCount: 1, createdAt: "", updatedAt: "", tracks: [] });
  const back = store().saveQueueToSource();
  useMusicStore.setState({ source: { kind: "playlist", id: 10, name: "Other" }, modified: true });
  await back;
  expect(store().modified).toBe(true);
});

test("editing the playlist the queue came from, in the panel, marks the queue as differing", async () => {
  const detail = (paths: string[], id = 3) => Response.json({
    id, name: "Mine", trackCount: paths.length, createdAt: "", updatedAt: "",
    tracks: paths.map(path => ({ path, available: true })),
  });
  routes["PATCH /api/music/playlists/3"] = body => detail((body as { paths: string[] }).paths);
  routes["POST /api/music/playlists/3/tracks"] = body => detail(["/m/a.mp3", "/m/b.mp3", ...(body as { paths: string[] }).paths]);
  routes["GET /api/music/playlists"] = () => Response.json({ playlists: [] });
  store().openFiles(["/m/a.mp3", "/m/b.mp3"]);
  useMusicStore.setState({ source: { kind: "playlist", id: 3, name: "Mine" }, modified: false });

  await store().setPlaylistTracks(3, ["/m/a.mp3"]);
  expect(store().modified).toBe(true);
  expect(paths()).toEqual(["/m/a.mp3", "/m/b.mp3"]);
  await store().setPlaylistTracks(3, ["/m/a.mp3", "/m/b.mp3"]);
  expect(store().modified).toBe(false);
  await store().addToPlaylist(3, ["/m/c.mp3"]);
  expect(store().modified).toBe(true);
  // Another playlist's edit says nothing about this queue.
  useMusicStore.setState({ modified: false });
  routes["PATCH /api/music/playlists/4"] = () => detail(["/m/z.mp3"], 4);
  await store().setPlaylistTracks(4, ["/m/z.mp3"]);
  expect(store().modified).toBe(false);
});

test("a save still counts when an open that was asked for meanwhile came to nothing", async () => {
  routes["POST /api/music/playlists"] = body =>
    Response.json({ id: 7, name: (body as { name: string }).name, trackCount: 1, createdAt: "", updatedAt: "", tracks: [] }, { status: 201 });
  routes["GET /api/music/playlists"] = () => Response.json({ playlists: [] });
  routes["GET /api/files/list"] = () => Response.json([]); // an empty folder
  store().openFiles(["/m/a.mp3"]);
  const saving = store().saveQueueAs("Mix");
  expect(await store().playFolder("/m/empty")).toBe(false);
  await saving;
  expect(store().source).toEqual({ kind: "playlist", id: 7, name: "Mix" });
  expect(store().modified).toBe(false);
});

test("clearing the queue cancels an open that is still out", async () => {
  routes["GET /api/music/playlists/3"] = () => Response.json({
    id: 3, name: "Slow", trackCount: 1, createdAt: "", updatedAt: "", tracks: [{ path: "/m/late.mp3", available: true }],
  });
  const slow = store().openPlaylist(3);
  store().clearQueue();
  await slow;
  expect(paths()).toEqual([]);
  expect(store().source).toBeNull();
  expect(calls.some(c => c.includes("late.mp3"))).toBe(false);
});

test("the expanded player opens on the tab asked for, else the last one, else the playlists when nothing is queued", () => {
  store().openPanel();
  expect(store().panelOpen).toBe(true);
  expect(store().panelTab).toBe("playlists");
  store().closePanel();
  store().openFiles(["/m/a.mp3"]);
  store().openPanel("playing");
  store().setPanelTab("queue");
  store().closePanel();
  store().openPanel();
  expect(store().panelTab).toBe("queue");
  store().reset();
  expect(store().panelOpen).toBe(false);
  expect(store().panelTab).toBe("playing");
});

test("after a tag edit the track's tags are read again and its cover gets a new address", async () => {
  let title = "Old";
  routes["GET /api/files/audio-meta"] = () => Response.json({ title, artist: null, album: null, hasArt: true });
  store().openFiles(["/m/a.mp3"]);
  await new Promise(r => setTimeout(r, 0));
  expect(store().meta["/m/a.mp3"]?.title).toBe("Old");
  const before = artUrl("/m/a.mp3", store().artVersions["/m/a.mp3"]);

  title = "New";
  await store().refreshMeta("/m/a.mp3");
  expect(store().meta["/m/a.mp3"]?.title).toBe("New");
  expect(artUrl("/m/a.mp3", store().artVersions["/m/a.mp3"])).not.toBe(before);
});

test("a tag read that was out before a refresh does not bring back the old tags", async () => {
  let release!: (r: Response) => void;
  const slowOld = new Promise<Response>(resolve => { release = resolve; });
  let calls = 0;
  (routes as Record<string, (body: unknown, url: URL) => Response | Promise<Response>>)["GET /api/files/audio-meta"] = () =>
    ++calls === 1 ? slowOld : Response.json({ title: "New", artist: null, album: null, hasArt: false });
  store().openFiles(["/m/a.mp3"]); // the first read, still out
  await store().refreshMeta("/m/a.mp3"); // the second, answered at once
  expect(store().meta["/m/a.mp3"]?.title).toBe("New");
  release(Response.json({ title: "Old", artist: null, album: null, hasArt: false }));
  // Several turns, so the late answer has been through the api layer and the store before we look.
  for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0));
  expect(store().meta["/m/a.mp3"]?.title).toBe("New");
});

test("a playlist track clicked in the editor plays from the list that was shown, not a fresh one", async () => {
  const shown = {
    id: 3, name: "Mine", trackCount: 3, createdAt: "", updatedAt: "",
    tracks: ["/m/a.mp3", "/m/b.mp3", "/m/c.mp3"].map(path => ({ path, available: true })),
  };
  // The server's list has been reordered since; it must not be asked.
  routes["GET /api/music/playlists/3"] = () => Response.json({ ...shown, tracks: [...shown.tracks].reverse() });
  store().openPlaylistTracks(shown, 1);
  expect(now()).toBe("/m/b.mp3");
  expect(store().source).toEqual({ kind: "playlist", id: 3, name: "Mine" });
  expect(paths()).toEqual(["/m/a.mp3", "/m/b.mp3", "/m/c.mp3"]);
  // The fetch harness records a request a turn after it is made: wait, then look. The list
  // is read once more to compare, but what plays is never replaced by what it answers.
  for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0));
  expect(paths()).toEqual(["/m/a.mp3", "/m/b.mp3", "/m/c.mp3"]);
  expect(now()).toBe("/m/b.mp3");
});

test("playing a list that another tab has since reordered marks the queue as differing", async () => {
  const detail = (paths: string[]) => Response.json({
    id: 3, name: "Mine", trackCount: paths.length, createdAt: "", updatedAt: "",
    tracks: paths.map(path => ({ path, available: true })),
  });
  const shown = { id: 3, name: "Mine", trackCount: 3, createdAt: "", updatedAt: "",
    tracks: ["/m/a.mp3", "/m/b.mp3", "/m/c.mp3"].map(path => ({ path, available: true })) };

  routes["GET /api/music/playlists/3"] = () => detail(["/m/c.mp3", "/m/b.mp3", "/m/a.mp3"]);
  store().openPlaylistTracks(shown, 0);
  for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0));
  expect(store().modified).toBe(true);
  expect(paths()).toEqual(["/m/a.mp3", "/m/b.mp3", "/m/c.mp3"]);

  // Unchanged on the server: nothing to save.
  routes["GET /api/music/playlists/3"] = () => detail(["/m/a.mp3", "/m/b.mp3", "/m/c.mp3"]);
  store().openPlaylistTracks(shown, 0);
  for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0));
  expect(store().modified).toBe(false);
});

test("a late answer from before a playlist edit does not clear the queue's differing mark", async () => {
  const detail = (paths: string[]) => Response.json({
    id: 3, name: "Mine", trackCount: paths.length, createdAt: "", updatedAt: "",
    tracks: paths.map(path => ({ path, available: true })),
  });
  const shown = { id: 3, name: "Mine", trackCount: 3, createdAt: "", updatedAt: "",
    tracks: ["/m/a.mp3", "/m/b.mp3", "/m/c.mp3"].map(path => ({ path, available: true })) };
  let release!: (r: Response) => void;
  const late = new Promise<Response>(resolve => { release = resolve; });
  const r = routes as Record<string, (body: unknown, url: URL) => Response | Promise<Response>>;
  r["GET /api/music/playlists/3"] = () => late; // the read that compares, answered last
  r["POST /api/music/playlists/3/tracks"] = () => detail(["/m/a.mp3", "/m/b.mp3", "/m/c.mp3", "/m/d.mp3"]);
  r["GET /api/music/playlists"] = () => Response.json({ playlists: [] });

  store().openPlaylistTracks(shown, 0); // the comparing read is out
  await store().addToPlaylist(3, ["/m/d.mp3"]); // the playlist now holds d as well
  expect(store().modified).toBe(true);
  release(detail(["/m/a.mp3", "/m/b.mp3", "/m/c.mp3"])); // what it read before the edit
  for (let i = 0; i < 5; i++) await new Promise(res => setTimeout(res, 0));
  expect(store().modified).toBe(true);
});

test("an edit to another playlist does not cancel the comparison for the one being played", async () => {
  const detail = (id: number, paths: string[]) => Response.json({
    id, name: `P${id}`, trackCount: paths.length, createdAt: "", updatedAt: "",
    tracks: paths.map(path => ({ path, available: true })),
  });
  const shown = { id: 3, name: "P3", trackCount: 2, createdAt: "", updatedAt: "",
    tracks: ["/m/a.mp3", "/m/b.mp3"].map(path => ({ path, available: true })) };
  let release!: (r: Response) => void;
  const late = new Promise<Response>(resolve => { release = resolve; });
  const r = routes as Record<string, (body: unknown, url: URL) => Response | Promise<Response>>;
  r["GET /api/music/playlists/3"] = () => late;
  r["PATCH /api/music/playlists/4"] = body => detail(4, (body as { paths: string[] }).paths);
  r["GET /api/music/playlists"] = () => Response.json({ playlists: [] });

  store().openPlaylistTracks(shown, 0);
  await store().setPlaylistTracks(4, ["/m/z.mp3"]); // another playlist, edited meanwhile
  release(detail(3, ["/m/b.mp3", "/m/a.mp3"])); // the saved order differs from what plays
  for (let i = 0; i < 5; i++) await new Promise(res => setTimeout(res, 0));
  expect(store().modified).toBe(true);
});

test("a save acknowledged after a later edit of the same playlist does not clear the queue's mark", async () => {
  const detail = (paths: string[]) => Response.json({
    id: 3, name: "Mine", trackCount: paths.length, createdAt: "", updatedAt: "",
    tracks: paths.map(path => ({ path, available: true })),
  });
  let release!: (r: Response) => void;
  const slow = new Promise<Response>(resolve => { release = resolve; });
  const r = routes as Record<string, (body: unknown, url: URL) => Response | Promise<Response>>;
  r["PATCH /api/music/playlists/3"] = () => slow; // the save, acknowledged last
  r["POST /api/music/playlists/3/tracks"] = () => detail(["/m/a.mp3", "/m/b.mp3", "/m/c.mp3"]);
  r["GET /api/music/playlists"] = () => Response.json({ playlists: [] });

  store().openFiles(["/m/a.mp3", "/m/b.mp3"]);
  useMusicStore.setState({ source: { kind: "playlist", id: 3, name: "Mine" }, modified: true });
  const saving = store().saveQueueToSource();
  await store().addToPlaylist(3, ["/m/c.mp3"]); // committed after the save, reported before its reply
  expect(store().modified).toBe(true);
  release(detail(["/m/a.mp3", "/m/b.mp3"]));
  await saving;
  expect(store().modified).toBe(true);
});
