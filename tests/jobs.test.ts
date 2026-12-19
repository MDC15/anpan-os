/**
 * The job engine behind installs, redeploys, updates, migrations and repairs.
 *
 * What it promises: one job per stack, work that does not depend on anyone watching, a log
 * a late viewer can read and then follow without gaps, and cancellation that stops the
 * subprocess.
 */
import { test, expect, describe, afterEach, spyOn } from "bun:test";
import { JobManager, JobError, processRunner, type JobEvent, type JobSummary } from "../src/lib/jobs";

/** Wait until job `id` has finished. */
async function settled(manager: JobManager, id: string): Promise<JobSummary> {
  for (let i = 0; i < 200; i++) {
    const job = manager.get(id)?.job;
    if (job && job.status !== "running") return job;
    await Bun.sleep(5);
  }
  throw new Error(`job ${id} did not finish`);
}

const spies: Array<{ mockRestore: () => void }> = [];
afterEach(() => { while (spies.length) spies.pop()!.mockRestore(); });

describe("JobManager", () => {
  test("a job runs to done, with its steps and lines in the log", async () => {
    const manager = new JobManager();
    const started = manager.start({ kind: "install", title: "Install a" }, async ctx => {
      ctx.step("Writing files");
      ctx.log("wrote it");
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const job = await settled(manager, started.job.id);
    expect(job.status).toBe("done");
    expect(job.error).toBeNull();
    expect(manager.get(job.id)!.log).toEqual(["▶ Writing files", "wrote it"]);
  });

  test("a JobError fails the job with its message as the error", async () => {
    const manager = new JobManager();
    const started = manager.start({ kind: "install", title: "Install b" }, async () => {
      throw new JobError("Port conflict: port 80/tcp");
    });
    if (!started.ok) throw new Error("not started");
    const job = await settled(manager, started.job.id);
    expect(job.status).toBe("failed");
    expect(job.error).toBe("Port conflict: port 80/tcp");
  });

  test("a second job for the same stack is refused while the first runs, and allowed after", async () => {
    const manager = new JobManager();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const first = manager.start({ kind: "install", title: "Install c", stack: "c" }, () => gate);
    if (!first.ok) throw new Error("not started");

    const second = manager.start({ kind: "redeploy", title: "Redeploy c", stack: "c" }, async () => {});
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.busyWith.id).toBe(first.job.id);
    expect(manager.activeFor("c")?.id).toBe(first.job.id);

    // Other stacks are not held up.
    expect(manager.start({ kind: "install", title: "Install d", stack: "d" }, async () => {}).ok).toBe(true);

    release();
    await settled(manager, first.job.id);
    expect(manager.activeFor("c")).toBeNull();
    expect(manager.start({ kind: "redeploy", title: "Redeploy c", stack: "c" }, async () => {}).ok).toBe(true);
  });

  test("log events carry sequence numbers continuing from the lines already held", async () => {
    const manager = new JobManager();
    const sub = manager.attach();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const started = manager.start({ kind: "update", title: "Update e" }, async ctx => {
      ctx.log("one");
      await gate;
      ctx.log("two");
    });
    if (!started.ok) throw new Error("not started");
    await Bun.sleep(5);

    // A late viewer reads what is held, then keeps only events past it.
    const held = manager.get(started.job.id)!;
    expect(held.log).toEqual(["one"]);
    expect(held.firstSeq + held.log.length).toBe(1);

    release();
    await settled(manager, started.job.id);
    sub.detach();
    const events: JobEvent[] = [];
    for await (const e of sub.events) events.push(e);
    const logs = events.filter(e => e.type === "log");
    expect(logs.map(e => e.type === "log" && [e.seq, e.line])).toEqual([[0, "one"], [1, "two"]]);
  });

  test("cancel kills the running command and ends the job as cancelled", async () => {
    const manager = new JobManager();
    let killed = false;
    spies.push(spyOn(processRunner, "run").mockImplementation((_argv, opts) => new Promise<number>(resolve => {
      opts.signal.addEventListener("abort", () => { killed = true; resolve(137); }, { once: true });
    })));

    const started = manager.start({ kind: "update", title: "Update f", stack: "f" }, async ctx => {
      await ctx.exec(["docker", "compose", "pull"], "/tmp");
    });
    if (!started.ok) throw new Error("not started");
    await Bun.sleep(5);
    expect(manager.cancel(started.job.id)).toBe("cancelling");

    const job = await settled(manager, started.job.id);
    expect(killed).toBe(true);
    expect(job.status).toBe("cancelled");
    expect(job.error).toBeNull();
    expect(manager.cancel(started.job.id)).toBe("finished");
  });

  test("past its commit point a job refuses a cancel and ends done; before it, a cancel stops it there", async () => {
    const manager = new JobManager();
    let publish!: () => void;
    const published = new Promise<void>(r => { publish = r; });
    const late = manager.start({ kind: "extract", title: "Extract a.zip" }, async ctx => {
      ctx.commit();
      await published;                       // the rename that makes the result visible
    });
    if (!late.ok) throw new Error("not started");
    expect(manager.cancel(late.job.id)).toBe("committed");
    publish();
    expect((await settled(manager, late.job.id)).status).toBe("done");

    let reachedCommit = false;
    const early = manager.start({ kind: "extract", title: "Extract b.zip" }, async ctx => {
      await Bun.sleep(5);
      ctx.commit();
      reachedCommit = true;
    });
    if (!early.ok) throw new Error("not started");
    expect(manager.cancel(early.job.id)).toBe("cancelling");
    expect((await settled(manager, early.job.id)).status).toBe("cancelled");
    expect(reachedCommit).toBe(false);
  });

  test("a command that exits non-zero fails the job naming the command", async () => {
    const manager = new JobManager();
    spies.push(spyOn(processRunner, "run").mockImplementation(async (_argv, opts) => {
      opts.onLine("Error: pull access denied");
      return 1;
    }));
    const started = manager.start({ kind: "update", title: "Update g" }, ctx =>
      ctx.exec(["docker", "compose", "pull"], "/tmp", "docker compose pull"));
    if (!started.ok) throw new Error("not started");
    const job = await settled(manager, started.job.id);
    expect(job.error).toBe("docker compose pull failed (exit code 1)");
    expect(manager.get(job.id)!.log).toContain("Error: pull access denied");
  });

  test("finished archive jobs are kept apart: a run of them never pushes out a stack job's outcome", async () => {
    const manager = new JobManager();
    const install = manager.start({ kind: "install", title: "Install f", stack: "f" }, async () => {});
    if (!install.ok) throw new Error("not started");
    await settled(manager, install.job.id);

    const archives: string[] = [];
    for (let i = 0; i < 60; i++) {
      const started = manager.start({ kind: i % 2 ? "compress" : "extract", title: `Archive ${i}` }, async () => {});
      if (!started.ok) throw new Error("not started");
      await settled(manager, started.job.id);
      archives.push(started.job.id);
    }
    expect(manager.get(install.job.id)?.job.status).toBe("done");
    // The archive family is capped on its own: the oldest ten are gone, the last fifty kept.
    expect(archives.filter(id => manager.get(id)).length).toBe(50);
    expect(manager.get(archives[0]!)).toBeNull();
    expect(manager.get(archives[59]!)).not.toBeNull();

    // And the other way: stack jobs past the cap leave the archive jobs where they are.
    for (let i = 0; i < 60; i++) {
      const started = manager.start({ kind: "redeploy", title: `Redeploy ${i}` }, async () => {});
      if (!started.ok) throw new Error("not started");
      await settled(manager, started.job.id);
    }
    expect(manager.get(install.job.id)).toBeNull();
    expect(archives.filter(id => manager.get(id)).length).toBe(50);
  });

  test("withStack skips a stack another job holds", async () => {
    const manager = new JobManager();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const holder = manager.start({ kind: "install", title: "Install h", stack: "h" }, () => gate);
    if (!holder.ok) throw new Error("not started");

    const ran: string[] = [];
    let bulkGate!: () => void;
    const afterStacks = new Promise<void>(r => { bulkGate = r; });
    let reachedEnd = false;
    const bulk = manager.start({ kind: "update-all", title: "Update 2 stacks" }, async ctx => {
      for (const name of ["h", "i"]) {
        const ok = await ctx.withStack(name, async () => { ran.push(name); });
        if (!ok) ctx.log(`skipped ${name}`);
      }
      reachedEnd = true;
      await afterStacks;
    });
    if (!bulk.ok) throw new Error("not started");
    while (!reachedEnd) await Bun.sleep(2);

    // Still running, yet "i" is free again: withStack gave it back when its work ended,
    // not only when the whole job finished.
    expect(manager.get(bulk.job.id)!.job.status).toBe("running");
    expect(manager.start({ kind: "redeploy", title: "Redeploy i", stack: "i" }, async () => {}).ok).toBe(true);

    bulkGate();
    await settled(manager, bulk.job.id);
    expect(ran).toEqual(["i"]);
    expect(manager.get(bulk.job.id)!.log).toContain("skipped h");
    release();
  });
});

describe("holdFiles: a write of a stack's files outside any job", () => {
  test("is refused, with the job, while a job holds the stack", async () => {
    const manager = new JobManager();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const job = manager.start({ kind: "redeploy", title: "Redeploy w", stack: "w" }, () => gate);
    if (!job.ok) throw new Error("not started");
    const held = manager.holdFiles("w");
    expect(held.ok).toBe(false);
    if (!held.ok) expect(held.busyWith.id).toBe(job.job.id);
    release();
    await settled(manager, job.job.id);
    const after = manager.holdFiles("w");
    expect(after.ok).toBe(true);
    if (after.ok) after.release();
  });

  test("holds a job started for the stack meanwhile until every write has ended", async () => {
    const manager = new JobManager();
    const first = manager.holdFiles("x");
    const second = manager.holdFiles("x");
    if (!first.ok || !second.ok) throw new Error("not held");
    let ran = false;
    const job = manager.start({ kind: "redeploy", title: "Redeploy x", stack: "x" }, async () => { ran = true; });
    // Started at once (the route answers 202) and holding the stack, so no new write begins...
    expect(job.ok).toBe(true);
    if (!job.ok) return;
    expect(manager.holdFiles("x").ok).toBe(false);
    // ...but its body waits for the writes already under way.
    await Bun.sleep(20);
    expect(ran).toBe(false);
    first.release();
    first.release();   // twice is once
    await Bun.sleep(20);
    expect(ran).toBe(false);
    second.release();
    expect((await settled(manager, job.job.id)).status).toBe("done");
    expect(ran).toBe(true);
  });

  test("a job cancelled while it waits for a write never runs its body", async () => {
    const manager = new JobManager();
    const held = manager.holdFiles("q");
    if (!held.ok) throw new Error("not held");
    let ran = false;
    const job = manager.start({ kind: "redeploy", title: "Redeploy q", stack: "q" }, async () => { ran = true; });
    if (!job.ok) throw new Error("not started");
    await Bun.sleep(5);
    expect(manager.cancel(job.job.id)).toBe("cancelling");
    held.release();
    const done = await settled(manager, job.job.id);
    expect(done.status).toBe("cancelled");
    expect(ran).toBe(false);
  });

  test("a job waiting for a write refuses a quick action that would not wait for its kind", async () => {
    const manager = new JobManager();
    const held = manager.holdFiles("r");
    if (!held.ok) throw new Error("not held");
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    let started = false;
    const job = manager.start({ kind: "migrate", title: "Migrate r", stack: "r" }, async () => { started = true; await gate; });
    if (!job.ok) throw new Error("not started");
    // A delete waits only for backups; this migration has yet to run, and would rebuild
    // the stack the delete removed.
    const waitFor = new Set(["backup"] as const);
    const refused = manager.hold("r", waitFor);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.busyWith.id).toBe(job.job.id);
    // Once its body runs, a job of that kind no longer stops the action, as before.
    held.release();
    while (!started) await Bun.sleep(2);
    const allowed = manager.hold("r", waitFor);
    expect(allowed.ok).toBe(true);
    if (allowed.ok) allowed.release();
    release();
    await settled(manager, job.job.id);
  });

  test("a job claiming the stack as it goes waits for the write, and other stacks are not held", async () => {
    const manager = new JobManager();
    const held = manager.holdFiles("y");
    if (!held.ok) throw new Error("not held");
    const ran: string[] = [];
    const claimed: boolean[] = [];
    const bulk = manager.start({ kind: "backup", title: "Back up y, z" }, async ctx => {
      claimed.push(await ctx.withStack("y", async () => { ran.push("y"); }));
      claimed.push(await ctx.withStack("z", async () => { ran.push("z"); }));
    });
    if (!bulk.ok) throw new Error("not started");
    await Bun.sleep(20);
    expect(ran).toEqual([]);
    // It took the stack before waiting, so the wait cannot be prolonged by a new write, and
    // a delete (which waits only for backups and restores) cannot run before the backup.
    const write = manager.holdFiles("y");
    expect(write.ok).toBe(false);
    if (!write.ok) expect(write.busyWith.id).toBe(bulk.job.id);
    const deleteKinds = new Set(["backup", "restore"] as const);
    const action = manager.hold("y", deleteKinds);
    expect(action.ok).toBe(false);
    if (!action.ok) expect(action.busyWith.id).toBe(bulk.job.id);
    held.release();
    await settled(manager, bulk.job.id);
    expect(claimed).toEqual([true, true]);
    expect(ran).toEqual(["y", "z"]);
    // Given back once its work there ended.
    const after = manager.holdFiles("y");
    expect(after.ok).toBe(true);
    if (after.ok) after.release();
  });

  test("a job cancelled while withStack waits for a write gives the stack back and never runs fn", async () => {
    const manager = new JobManager();
    const held = manager.holdFiles("u");
    if (!held.ok) throw new Error("not held");
    let ran = false;
    let waiting = false;
    const bulk = manager.start({ kind: "backup", title: "Back up u" }, async ctx => {
      waiting = true;
      await ctx.withStack("u", async () => { ran = true; });
    });
    if (!bulk.ok) throw new Error("not started");
    while (!waiting) await Bun.sleep(2);
    await Bun.sleep(5);
    expect(manager.activeFor("u")?.id).toBe(bulk.job.id);
    expect(manager.cancel(bulk.job.id)).toBe("cancelling");
    held.release();
    const done = await settled(manager, bulk.job.id);
    expect(done.status).toBe("cancelled");
    expect(ran).toBe(false);
    expect(manager.activeFor("u")).toBeNull();
    const after = manager.hold("u", "all");
    expect(after.ok).toBe(true);
    if (after.ok) after.release();
  });

  test("withStack still skips a stack a quick action other than a write holds", async () => {
    const manager = new JobManager();
    const write = manager.holdFiles("v");
    const action = manager.hold("v", "all");
    if (!write.ok || !action.ok) throw new Error("not held");
    const claimed: boolean[] = [];
    const bulk = manager.start({ kind: "backup", title: "Back up v" }, async ctx => {
      claimed.push(await ctx.withStack("v", async () => {}));
    });
    if (!bulk.ok) throw new Error("not started");
    await settled(manager, bulk.job.id);
    expect(claimed).toEqual([false]);
    write.release();
    action.release();
  });
});
