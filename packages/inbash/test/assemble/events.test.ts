/**
 * The event log: pre-open events live in memory; once the db opens, the epoch drops the
 * batches queued before the rebase, so each event is persisted once, above the old max.
 */
import { describe, expect, it } from "vitest";
import { createLazyDb } from "../../src/runtime/assemble/db.ts";
import { createEventLog } from "../../src/runtime/assemble/events.ts";
import { createMemoryDb, type Db } from "../../src/runtime/db/index.ts";
import type { RuntimeEvent } from "../../src/core/events.ts";
import { TestStore } from "../core/helpers.ts";

const prefilled = async (max: number): Promise<Db> => {
  const db = await createMemoryDb();
  const old: RuntimeEvent[] = [];
  for (let seq = 1; seq <= max; seq++) old.push({ seq, at: seq, source: "machine:main", type: "machine.phase", data: { phase: "down", detail: "old" } } as RuntimeEvent);
  if (old.length > 0) await db.eventAppend(old);
  return db;
};

const setup = async (max: number, persist?: number) => {
  const real = await prefilled(max);
  const errors: unknown[] = [];
  const lazy = createLazyDb({ injected: real, node: true, storage: "memory", scope: "default", afterOpen: async (d) => log.rebase(await d.eventMaxSeq()) });
  const log = createEventLog({ db: lazy, persist, onError: (e) => errors.push(e) });
  return { real, lazy, log, errors };
};

describe("createEventLog", () => {
  it("history reads memory before the open", async () => {
    const { log } = await setup(0);
    new TestStore(log.state, "a");
    const rows = await log.events.history({ limit: 10 });
    expect(rows.map((e) => e.type)).toContain("controller.registered");
  });

  it("rebase drops the stale pre-open batch: each event is persisted once, above the old max", async () => {
    const { real, lazy, log, errors } = await setup(100);
    new TestStore(log.state, "a");
    await lazy.open();
    await log.drained();
    const rows = await real.eventRange({ after: 0, limit: 1000 });
    const registered = rows.filter((e) => e.type === "controller.registered");
    expect(registered).toHaveLength(1);
    expect(registered[0]!.seq).toBeGreaterThan(100);
    expect(rows.filter((e) => e.seq <= 100).every((e) => e.type === "machine.phase")).toBe(true);
    expect(errors).toEqual([]);
  });

  it("history reads the db after the open, previous sessions included", async () => {
    const { lazy, log } = await setup(3);
    new TestStore(log.state, "a");
    await lazy.open();
    const rows = await log.events.history({ limit: 100 });
    expect(rows[0]!.seq).toBe(1);
    expect(rows.some((e) => e.type === "controller.registered" && e.seq > 3)).toBe(true);
    const filtered = await log.events.history({ limit: 100, filter: { types: ["controller.registered"] } });
    expect(filtered.every((e) => e.type === "controller.registered")).toBe(true);
  });

  it("no rebase on an empty db: seqs start at 1 and nothing is dropped", async () => {
    const { real, lazy, log } = await setup(0);
    new TestStore(log.state, "a");
    await lazy.open();
    await log.drained();
    const rows = await real.eventRange({ after: 0, limit: 10 });
    expect(rows.map((e) => e.seq)).toEqual([1]);
  });

  it("prunes the db to `persist` rows", async () => {
    const { real, lazy, log } = await setup(0, 2);
    await lazy.open();
    const store = new TestStore(log.state, "a");
    for (let i = 0; i < 5; i++) store.write(`k${i}`);
    await log.drained();
    const rows = await real.eventRange({ after: 0, limit: 100 });
    expect(rows.length).toBeLessThanOrEqual(2);
    expect(rows[rows.length - 1]!.seq).toBe(log.events.seq());
  });
});
