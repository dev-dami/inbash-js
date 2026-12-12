// The boot path on real v86: cold -> clean session save on shutdown -> restore without REAP;
// a visibility save with a live process -> restore with REAP; a key change -> cold.
// Every test seeds its own scope (snapshot dir) and Db, so any one runs alone (`-t`). Two "tabs" share one Db (BootOptions.db); the first one's Db dies before its shutdown, like a tab
// that closes mid-run, so its live cron run is still `running` when the second one restores.
import { copyFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { boot, type Runtime } from "../../src/runtime/boot.ts";
import { createMemoryDb, type Db } from "../../src/runtime/db/index.ts";
import { snapshotStore } from "../../src/rootfs/snapshot.ts";

const MB = 1024 * 1024;
/** Restore must beat this fraction of the cold boot measured in the same test (load slows both alike). */
const RESTORE_RATIO = 0.5;
/** Generous ceiling for a loaded CI box; the ratio is the real check. */
const RESTORE_CEIL_MS = 15_000;

interface Scoped {
  readonly scope: string;
  readonly dir: string;
  readonly store: ReturnType<typeof snapshotStore>;
}
const runtimes: Runtime[] = [];
const dbs: Db[] = [];
const dirs: string[] = [];
let seq = 0;

function freshScope(): Scoped {
  const scope = `test-snap-${process.pid}-${Date.now()}-${seq++}`;
  const dir = join(homedir(), ".cache", "inbash", "snapshots", scope);
  dirs.push(dir);
  return { scope, dir, store: snapshotStore({ scope, backend: "fs" }) };
}

/** Why a restore did not happen: the machine's fallback + save error and what the snapshot dir holds. Appended to assertion messages so a CI flake explains itself. */
async function why(r: Runtime, sd: Scoped): Promise<string> {
  const d = r.machine.inspect().detail;
  const index = await readFile(join(sd.dir, "index.json"), "utf8").catch((e: unknown) => `<no index: ${String(e)}>`);
  const files = await readdir(sd.dir).catch(() => [] as string[]);
  return `restoreFallback=${JSON.stringify(d.restoreFallback ?? null)} saveError=${JSON.stringify(d.saveError ?? null)} index=${index} files=${files.join(",")}`;
}

/** `sleep 100` processes in the guest as [pid, ppid]. Harness execs (ps across uids, /root writes)
 * use trust "app": the default "agent" trust now runs as a pool uid with /proc isolation. */
async function sleeps(r: Runtime): Promise<number[][]> {
  const ps = await r.exec("ps -o pid,ppid,args", { reject: false, trust: "app" });
  return ps.stdout.split("\n").filter((l) => / sleep 100$/.test(l)).map((l) => l.trim().split(/\s+/).slice(0, 2).map(Number));
}

/** A stand-in for `document` so the runtime's visibilitychange listener can be driven from Node. */
const fakeDoc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });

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

const start = async (sc: Scoped, memory: number, db: Db): Promise<Runtime> => {
  const runtime = await boot({ scope: sc.scope, memory, snapshot: "session", db, net: { allow: [] } });
  runtimes.push(runtime);
  return runtime;
};

interface Seeded extends Scoped {
  readonly db: Db;
  /** ms of the cold boot that seeded this scope, measured here: the yardstick for restore limits. */
  readonly coldMs: number;
  /** Guest pids of the `sleep 100` processes the seeding machine left running (withProcs). */
  readonly oldPids: number[];
}

/**
 * Cold boot a fresh scope, optionally leave a file + store value + live sleep + live cron run behind,
 * wait for the golden write, then let the tab die and shut down cleanly (the clean session snapshot).
 */
async function seed(withProcs: boolean): Promise<Seeded> {
  const sc = freshScope();
  const db = await createMemoryDb();
  dbs.push(db);
  const tab = mortal(db);
  const t0 = performance.now();
  const first = await start(sc, 128 * MB, tab.db);
  const coldMs = Math.round(performance.now() - t0);
  expect(first.machine.inspect().detail.restoreMs).toBeNull();
  let oldPids: number[] = [];
  if (withProcs) {
    const w = await first.exec("echo snapshot-ok > /root/marker.txt && sync", { reject: false, trust: "app" });
    expect(w.exitCode).toBe(0);
    await first.store("s").set("k", { v: 42 });
    const sleep = first.exec("sleep 100", { reject: false });
    await until(() => sleep.inspect().detail.pid ?? undefined, 20_000, "sleep to spawn");
    const job = await first.cron.register({ id: "slow", schedule: "0 0 1 1 *", command: "sleep 100" });
    void job.run().catch(() => {});
    await until(async () => ((await job.history(5)).find((r) => r.status === "running") ? true : undefined), 20_000, "cron run to start");
  }
  // Wait for the golden write (idle time after the cold boot).
  await until(async () => ((await sc.store.list()).some((i) => i.kind === "golden") ? true : undefined), 60_000, "golden snapshot");
  if (withProcs) {
    // Cron claims the run before the guest starts its process. Wait for both PIDs in one ps listing.
    oldPids = await until(async () => {
      const rows = await sleeps(first);
      return rows.length >= 2 ? rows.map(([pid]) => pid!) : undefined;
    }, 20_000, "both sleep processes to appear in the guest");
    expect(oldPids.length).toBe(2);
  }
  tab.kill();
  await first.shutdown();
  return { ...sc, db, coldMs, oldPids };
}

/** Assert a restore against the cold boot of the same test, and report the raw numbers. */
function expectFastRestore(label: string, restoreMs: number, coldMs: number): void {
  process.stdout.write(`[snapshot] ${label} restoreMs=${restoreMs} coldMs=${coldMs} ratio=${(restoreMs / coldMs).toFixed(2)}\n`);
  expect(restoreMs).toBeLessThan(RESTORE_RATIO * coldMs);
  expect(restoreMs).toBeLessThan(RESTORE_CEIL_MS);
}

afterEach(async () => {
  for (const r of runtimes.splice(0)) await r.shutdown().catch(() => {});
  for (const db of dbs.splice(0)) await db.close().catch(() => {});
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("snapshot boot path (real v86)", () => {
  it("cold boot, then guest file + store value + live sleep + live cron run; the tab dies: a clean session snapshot", async () => {
    const sd = await seed(true);
    const infos = await sd.store.list();
    const session = infos.find((i) => i.kind === "session");
    const golden = infos.find((i) => i.kind === "golden");
    expect(session).toBeDefined();
    expect(golden).toBeDefined();
    // Shutdown cancels processes before it saves: a clean snapshot.
    expect(session!.live).toBe(false);
    // stdout, not console.log: the reporter drops console output of passing tests.
    process.stdout.write(`[snapshot] cold bootMs=${sd.coldMs}; golden raw=${golden!.bytes} stored=${golden!.stored} gzip=${golden!.gzip}; session raw=${session!.bytes} stored=${session!.stored} gzip=${session!.gzip}\n`);
  });

  it("the next boot restores the clean session snapshot well under a cold boot, without REAP: file and store value there, old sleeps gone, cron run interrupted", async () => {
    const sd = await seed(true);
    const second = await start(sd, 128 * MB, sd.db);
    const detail = second.machine.inspect().detail;
    expect(detail.phase).toBe("ready");
    expect.soft(detail.restoreMs, `second boot cold-booted: ${await why(second, sd)}`).not.toBeNull();
    expect(detail.restoreFallback ?? null).toBeNull();
    expectFastRestore("node", detail.restoreMs!, sd.coldMs);
    const phases = (await second.events.history({ after: 0, limit: 10_000, filter: { types: ["machine.phase"] } })).map((e) => (e.data as { phase: string }).phase);
    expect(phases).toContain("restoring");
    const cat = await second.exec("cat /root/marker.txt", { reject: false, trust: "app" });
    expect(cat.stdout.trim()).toBe("snapshot-ok");
    expect(await second.store("s").get("k")).toEqual({ v: 42 });
    // The interrupted cron run is retried at once (maxRetries 2), so one *new* `sleep 100` may run.
    const now = await sleeps(second);
    expect(now.filter(([pid]) => sd.oldPids.includes(pid!))).toEqual([]);
    const runs = await second.cron.get("slow")!.history(5);
    expect(runs.some((r) => r.status === "interrupted")).toBe(true);
    expect(now.length).toBeLessThanOrEqual(runs.filter((r) => r.status === "running").length);
    await second.cron.get("slow")!.cancel("test done");
  });

  it("a visibility save with a live process restores with REAP: every prior process killed", async () => {
    const sd = await seed(false);
    (globalThis as { document?: unknown }).document = fakeDoc;
    let third!: Runtime;
    try {
      third = await start(sd, 128 * MB, sd.db);
    } finally {
      delete (globalThis as { document?: unknown }).document;
    }
    const aside = await mkdtemp(join(tmpdir(), "inbash-snap-"));
    try {
      expect.soft(third.machine.inspect().detail.restoreMs, `third boot cold-booted: ${await why(third, sd)}`).not.toBeNull();
      const sleep = third.exec("sleep 100", { reject: false });
      await until(() => sleep.inspect().detail.pid ?? undefined, 20_000, "sleep to spawn");
      expect((await sleeps(third)).length).toBeGreaterThan(0);
      const before = (await sd.store.list()).find((i) => i.kind === "session")?.savedAt ?? 0;
      fakeDoc.visibilityState = "hidden";
      fakeDoc.dispatchEvent(new Event("visibilitychange"));
      const live = await until(async () => (await sd.store.list()).find((i) => i.kind === "session" && i.savedAt > before), 60_000, "visibility save");
      expect(live.live).toBe(true);
      // The browser kills a hidden tab without a shutdown: keep the hidden-save snapshot,
      // let the clean shutdown save happen, then put the hidden one back.
      for (const f of ["index.json", live.file]) await copyFile(join(sd.dir, f), join(aside, f));
      await third.shutdown();
      for (const f of ["index.json", live.file]) await copyFile(join(aside, f), join(sd.dir, f));
    } finally {
      fakeDoc.visibilityState = "visible";
      await rm(aside, { recursive: true, force: true });
    }
    const fourth = await start(sd, 128 * MB, sd.db);
    const detail = fourth.machine.inspect().detail;
    // A cold boot here would be a silent fallback: say why.
    expect.soft(detail.restoreMs, `fourth boot cold-booted: ${await why(fourth, sd)}`).not.toBeNull();
    expect(await sleeps(fourth)).toEqual([]);
    expectFastRestore("node live", detail.restoreMs!, sd.coldMs);
  });

  it("a memory change invalidates the key: cold boot, old blobs pruned", async () => {
    const sd = await seed(false);
    const third = await start(sd, 160 * MB, sd.db);
    expect(third.machine.inspect().detail.restoreMs).toBeNull();
    await until(async () => ((await sd.store.list()).some((i) => i.kind === "golden") ? true : undefined), 60_000, "new golden snapshot");
    await third.shutdown();
    const keys = new Set((await sd.store.list()).map((i) => i.key));
    expect(keys.size).toBe(1);
  });
});
