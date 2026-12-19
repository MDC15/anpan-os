import { test, expect, beforeAll, afterAll } from "bun:test";
import type { JobSummary } from "../src/public/app/stores/jobsStore";
import type { FileEntry } from "../src/public/app/pages/files/types";

/**
 * When a compress or extract ends, the store reloads the folder it wrote into if that folder
 * is on screen. A navigation into that folder can already be loading at that moment, having
 * read it before the job's output was there; its listing must not be the last word. This
 * drives the real store with the network replaced, holding the first listing in flight
 * across the job's end.
 */

/** What the fake server lists in /b: before the job's output, then after. */
const before = [{ name: "old.txt", path: "/b/old.txt", isDir: false }];
const after  = [...before, { name: "photos", path: "/b/photos", isDir: true }];

let release: () => void = () => {};
let listsOfB = 0;

const realFetch = globalThis.fetch;

const job: JobSummary = {
  id: "job-1", kind: "extract", title: "Extract photos.zip", stack: null, status: "running",
  step: "", progress: null, startedAt: Date.now(), finishedAt: null, error: null, lines: 0,
};

beforeAll(() => {
  globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    if (url.pathname === "/api/files/extract") return Response.json({ job }, { status: 202 });
    if (url.pathname === "/api/files/list" && url.searchParams.get("path") === "/b") {
      listsOfB++;
      // The first listing read the folder before the output existed, and answers late.
      if (listsOfB === 1) {
        await new Promise<void>(r => { release = r; });
        return Response.json(before);
      }
      return Response.json(after);
    }
    return Response.json({ error: "offline" }, { status: 401 });
  }) as unknown as typeof fetch;
});

afterAll(() => { globalThis.fetch = realFetch; });

/** Poll until `cond` holds, or give up after `ms`. */
async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(10)) if (cond()) return true;
  return cond();
}

test("a job that ends while its folder is loading still shows its output", async () => {
  const { useFileStore } = await import("../src/public/app/stores/fileStore");
  const { useJobsStore } = await import("../src/public/app/stores/jobsStore");
  const names = () => useFileStore.getState().entries.map(e => e.name);

  await useFileStore.getState().extract(
    { name: "photos.zip", path: "/a/photos.zip", isDir: false } as FileEntry,
    "/b",
  );

  // The user opens /b; its listing is on its way when the job ends.
  const navigation = useFileStore.getState().navigateTo("/b");
  expect(await waitFor(() => listsOfB === 1, 1000)).toBe(true);
  useJobsStore.getState().track({ ...job, status: "done", finishedAt: Date.now(), lines: 1 });

  release();
  await navigation;
  expect(useFileStore.getState().currentPath).toBe("/b");
  expect(await waitFor(() => names().includes("photos"), 1000)).toBe(true);
  expect(listsOfB).toBe(2);
});
