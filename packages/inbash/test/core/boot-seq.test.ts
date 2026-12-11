/**
 * Seq continuity at boot: the db already holds a previous session's events
 * (max = 3, below the create-time registrations; max = 100, above them). The
 * pre-open events are re-stamped above the max and persisted exactly once, and
 * controller snapshots committed before the open carry the re-stamped seqs.
 */
import { describe, expect, it, vi } from "vitest";
import { create } from "../../src/runtime/boot.ts";
import { createMemoryDb, type Db } from "../../src/runtime/db/index.ts";
import type { RuntimeEvent } from "../../src/core/events.ts";
import { createTestGuest } from "../../src/testing/index.ts";

const prefilled = async (max: number): Promise<Db> => {
  const db = await createMemoryDb();
  const old: RuntimeEvent[] = [];
  for (let seq = 1; seq <= max; seq++) old.push({ seq, at: seq, source: "machine:main", type: "machine.phase", data: { phase: "down", detail: "old" } } as RuntimeEvent);
  await db.eventAppend(old);
  return db;
};

describe.each([3, 100])("boot over a db with max seq %i", (max) => {
  it("persists every pre-open event once, above the max, gap-free", async () => {
    const db = await prefilled(max);
    const errors: unknown[] = [];
    const runtime = create({ kernel: { guest: createTestGuest() }, db, tabs: "exclusive" });
    const kv = runtime.store("t");
    void runtime.store("u").set("x", 0);
    // Calls made before start commit their dispatch events now and wait for the db.
    const early = [kv.set("a", 1), kv.set("b", 2), kv.set("c", 3)];
    const preOpen = runtime.state.events.seq();
    expect(preOpen).toBeGreaterThan(3);
    await runtime.machine.start();
    await Promise.all(early).catch((e: unknown) => errors.push(e));
    await kv.set("k", "v").catch((e: unknown) => errors.push(e));
    expect(await kv.get("b")).toBe(2);
    const all = await runtime.events.history({ after: 0, limit: 10_000 });
    const seqs = all.map((e) => e.seq);
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1));
    expect(all.slice(max).filter((e) => (e.data as { detail?: unknown } | null)?.detail === "old")).toEqual([]);
    expect(seqs.at(-1)).toBe(runtime.state.events.seq());
    // Every pre-open event is persisted under its new seq.
    expect(all.filter((e) => e.type === "op.dispatched" && e.seq > max).length).toBeGreaterThanOrEqual(4);
    // Cached controller snapshots moved with their events.
    expect(runtime.state.get("machine:main")!.inspect().seq).toBeGreaterThan(max);
    for (const snap of runtime.state.getSnapshot().controllers.values()) expect(snap.seq).toBeGreaterThan(max);
    expect(errors).toEqual([]);
    await runtime.shutdown();
    expect(await db.eventMaxSeq()).toBe(runtime.state.events.seq());
    await db.close();
  });
});

/** A Db whose calls reject once `kill()` is called (the tab died). */
const mortal = (db: Db): { readonly db: Db; readonly kill: () => void } => {
  let dead = false;
  const proxy = new Proxy(db, {
    get: (target, key, receiver) => {
      const value = Reflect.get(target, key, receiver) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => (dead ? Promise.reject(new Error("tab died")) : (value as (...a: unknown[]) => unknown).apply(target, args));
    },
  });
  return { db: proxy, kill: () => (dead = true) };
};

describe("two tabs in turn over one db", () => {
  // B2b seq collision: the second boot must start above the true persisted max. Only one
  // runtime may write the db at a time (the leader lock in browsers; in tests, shut down first).
  it("the next boot continues above the dead tab's last persisted event: no duplicate seq, gap-free", async () => {
    const shared = await createMemoryDb();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const tab = mortal(shared);
      const first = create({ kernel: { guest: createTestGuest() }, db: tab.db, tabs: "exclusive" });
      await first.machine.start();
      await first.store("s").set("k", 1);
      await first.events.history({ after: 0, limit: 1 }); // waits for the sink chain
      const persisted = await shared.eventMaxSeq();
      expect(persisted).toBe(first.state.events.seq());
      tab.kill();
      await first.store("s").set("k", 2).catch(() => {});
      await first.shutdown();
      // The dead tab's later events (the failed set, shutdown) never reached the db.
      expect(await shared.eventMaxSeq()).toBe(persisted);
      expect(first.state.events.seq()).toBeGreaterThan(persisted);
      errors.mockClear();

      const second = create({ kernel: { guest: createTestGuest() }, db: shared, tabs: "exclusive" });
      await second.machine.start();
      expect(await second.store("s").get("k")).toBe(1);
      await second.store("s").set("k", 3);
      await second.shutdown();
      expect(errors.mock.calls.map((c) => String(c[0]))).toEqual([]);
      const seqs = (await shared.eventRange({ after: 0, limit: 10_000 })).map((e) => e.seq);
      expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1));
      expect(seqs.at(-1)).toBe(second.state.events.seq());
    } finally {
      errors.mockRestore();
      await shared.close();
    }
  });
});
