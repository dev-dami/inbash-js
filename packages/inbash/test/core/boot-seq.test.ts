/**
 * Seq continuity at boot: the db already holds a previous session's events
 * (max = 3, below the create-time registrations; max = 100, above them). The
 * pre-open events are re-stamped above the max and persisted exactly once, and
 * controller snapshots committed before the open carry the re-stamped seqs.
 */
import { describe, expect, it } from "vitest";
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
    const runtime = create({ kernel: { guest: createTestGuest() }, db, tabs: "solo" });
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
