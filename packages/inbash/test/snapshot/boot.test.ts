// The boot path on real v86: cold -> session save on shutdown -> restore, and a key change -> cold.
// Two "tabs" share one Db (BootOptions.db); the first one's Db dies before its shutdown, like a tab
// that closes mid-run, so its live cron run is still `running` when the second one restores.
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { boot, type Runtime } from "../../src/runtime/boot.ts";
import { createMemoryDb, type Db } from "../../src/runtime/db/index.ts";
import { snapshotStore } from "../../src/rootfs/snapshot.ts";

const MB = 1024 * 1024;
const scope = `test-snap-${process.pid}-${Date.now()}`;
const dir = join(homedir(), ".cache", "inbash", "snapshots", scope);
const runtimes: Runtime[] = [];
let shared: Db;

async function until<T>(probe: () => Promise<T | undefined> | T | undefined, ms: number, what: string): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** A Db whose calls reject once `kill()` is called (the tab died). */
function mortal(db: Db): { readonly db: Db; readonly kill: () => void } {
  let dead = false;
  const proxy = new Proxy(db, {
    get: (target, key, receiver) => {
      const value = Reflect.get(target, key, receiver) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => (dead ? Promise.reject(new Error("tab died")) : (value as (...a: unknown[]) => unknown).apply(target, args));
    },
  });
  return { db: proxy, kill: () => (dead = true) };
}

const start = async (memory: number, db: Db): Promise<Runtime> => {
  const runtime = await boot({ scope, memory, snapshot: "session", db, net: { allow: [] } });
  runtimes.push(runtime);
  return runtime;
};

afterAll(async () => {
  for (const r of runtimes) await r.shutdown().catch(() => {});
  await shared?.close().catch(() => {});
  await rm(dir, { recursive: true, force: true });
});

describe("snapshot boot path (real v86)", () => {
  const phases: string[] = [];
  let first: Runtime;
  let second: Runtime;

  it("cold boot, then guest file + store value + live sleep + live cron run; the tab dies", async () => {
    shared = await createMemoryDb();
    const tab = mortal(shared);
    first = await start(128 * MB, tab.db);
    expect(first.machine.inspect().detail.restoreMs).toBeNull();
    const w = await first.exec("echo snapshot-ok > /root/marker.txt && sync", { reject: false });
    expect(w.exitCode).toBe(0);
    await first.store("s").set("k", { v: 42 });
    const sleep = first.exec("sleep 100", { reject: false });
    await until(() => sleep.inspect().detail.pid ?? undefined, 20_000, "sleep to spawn");
    const job = await first.cron.register({ id: "slow", schedule: "0 0 1 1 *", command: "sleep 100" });
    void job.run().catch(() => {});
    await until(async () => ((await job.history(5)).find((r) => r.status === "running") ? true : undefined), 20_000, "cron run to start");
    // Wait for the golden write (idle time after the cold boot).
    const store = snapshotStore({ scope, backend: "fs" });
    await until(async () => ((await store.list()).some((i) => i.kind === "golden") ? true : undefined), 60_000, "golden snapshot");
    tab.kill();
    await first.shutdown();
    const infos = await store.list();
    const session = infos.find((i) => i.kind === "session");
    const golden = infos.find((i) => i.kind === "golden");
    expect(session).toBeDefined();
    // stdout, not console.log: the reporter drops console output of passing tests.
    process.stdout.write(`[snapshot] golden raw=${golden!.bytes} stored=${golden!.stored} gzip=${golden!.gzip}; session raw=${session!.bytes} stored=${session!.stored} gzip=${session!.gzip}\n`);
  });

  it("the next boot restores the session snapshot in < 2 s: file and store value there, sleep gone, cron run interrupted", async () => {
    second = await boot({ scope, memory: 128 * MB, snapshot: "session", db: shared, net: { allow: [] } }).then((r) => (runtimes.push(r), r));
    // Shut down even when an assertion fails: the next test boots over the same Db, and two live
    // runtimes on one Db hand out the same seqs ("event seq N exists"); browsers prevent that with the leader lock.
    try {
      const detail = second.machine.inspect().detail;
      process.stdout.write(`[snapshot] node restoreMs=${detail.restoreMs} bootMs=${detail.bootMs}\n`);
      expect(detail.phase).toBe("ready");
      expect(detail.restoreMs).not.toBeNull();
      // Soft: a slow restore still runs (and reports) the functional checks below.
      expect.soft(detail.restoreMs!).toBeLessThan(2_000);
      const phaseEvents = (await second.events.history({ after: 0, limit: 10_000, filter: { types: ["machine.phase"] } })).map((e) => (e.data as { phase: string }).phase);
      phases.push(...phaseEvents);
      expect(phases).toContain("restoring");
      const cat = await second.exec("cat /root/marker.txt", { reject: false });
      expect(cat.stdout.trim()).toBe("snapshot-ok");
      expect(await second.store("s").get("k")).toEqual({ v: 42 });
      const ps = await second.exec("ps -o args | grep -c '^sleep 100' || true", { reject: false });
      expect(ps.stdout.trim()).toBe("0");
      const runs = await second.cron.get("slow")!.history(5);
      expect(runs[0]?.status).toBe("interrupted");
      await second.cron.get("slow")!.cancel("test done");
    } finally {
      await second.shutdown();
    }
  });

  it("a memory change invalidates the key: cold boot, old blobs pruned", async () => {
    const third = await start(160 * MB, shared);
    expect(third.machine.inspect().detail.restoreMs).toBeNull();
    const store = snapshotStore({ scope, backend: "fs" });
    await until(async () => ((await store.list()).some((i) => i.kind === "golden") ? true : undefined), 60_000, "new golden snapshot");
    await third.shutdown();
    const keys = new Set((await store.list()).map((i) => i.key));
    expect(keys.size).toBe(1);
  });
});
