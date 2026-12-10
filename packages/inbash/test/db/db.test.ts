import { beforeEach, describe, expect, it } from "vitest";
import { createMemoryDb, DbError, SCHEMA_VERSION, type Db } from "../../src/runtime/db/index.ts";
import { loadSqlite, openCore } from "../../src/runtime/db/sqlite.ts";
import type { JobRow } from "../../src/runtime/cron.ts";
import type { RuntimeEvent } from "../../src/core/events.ts";

let clock = 1_000_000;
const now = (): number => clock;
let db: Db;

beforeEach(async () => {
  clock = 1_000_000;
  db = await createMemoryDb({ now });
});

const job = (id: string): JobRow => ({
  id,
  schedule: "*/5 * * * *",
  tz: null,
  command: JSON.stringify({ argv: ["echo", "hi"] }),
  catch_up: "true",
  max_retries: 2,
  backoff_ms: 30_000,
  timeout_ms: 600_000,
  next_run: 2_000_000,
  last_run: null,
  status: "active",
  retries: 0,
  updated_at: clock,
});

describe("kv", () => {
  it("round-trips JSON values", async () => {
    const value = { a: [1, 2.5, "x", null, true], b: { c: "ü\u0000" }, d: -0.125 };
    const written = await db.kvSet("ns", "k", value);
    expect(written).toMatchObject({ ok: true, entry: { key: "k", value, rev: 1, updatedAt: clock, expiresAt: null } });
    expect((await db.kvGet("ns", "k"))?.value).toEqual(value);
    expect(await db.kvGet("other", "k")).toBeUndefined();
  });

  it("rejects non-JSON values with not-json", async () => {
    for (const bad of [undefined, Number.NaN, Infinity, () => 1, 10n, new Date(0), { x: undefined }, [Symbol("s")]]) {
      await expect(db.kvSet("ns", "k", bad as never)).rejects.toMatchObject({ code: "not-json" });
    }
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    await expect(db.kvSet("ns", "k", cyclic as never)).rejects.toBeInstanceOf(DbError);
    expect(await db.kvGet("ns", "k")).toBeUndefined();
  });

  it("hides a TTL row at exactly expires_at and sweep deletes it", async () => {
    await db.kvSet("ns", "t", "v", { ttl: 5 });
    await db.kvSet("ns", "keep", "v");
    clock += 4_999;
    expect((await db.kvGet("ns", "t"))?.expiresAt).toBe(1_005_000);
    clock += 1;
    expect(await db.kvGet("ns", "t")).toBeUndefined();
    expect((await db.kvList("ns")).map((e) => e.key)).toEqual(["keep"]);
    expect(await db.kvSweep()).toEqual([{ ns: "ns", key: "t", rev: 1 }]);
    expect(await db.kvSweep()).toEqual([]);
    expect(await db.kvGet("ns", "keep")).toBeDefined();
  });

  it("compare-and-set on rev (0 = absent)", async () => {
    expect(await db.kvSet("ns", "c", 1, { ifRev: 1 })).toEqual({ ok: false, code: "conflict", rev: 0 });
    expect(await db.kvSet("ns", "c", 1, { ifRev: 0 })).toMatchObject({ ok: true, entry: { rev: 1 } });
    expect(await db.kvSet("ns", "c", 2, { ifRev: 0 })).toEqual({ ok: false, code: "conflict", rev: 1 });
    expect(await db.kvSet("ns", "c", 2, { ifRev: 1 })).toMatchObject({ ok: true, entry: { rev: 2, value: 2 } });
    expect(await db.kvSet("ns", "c", 3)).toMatchObject({ ok: true, entry: { rev: 3 } });
    expect((await db.kvGet("ns", "c"))?.value).toBe(3);
  });

  it("treats an expired row as absent for CAS, rev keeps rising", async () => {
    await db.kvSet("ns", "e", "a", { ttl: 1 });
    clock += 1_000;
    expect(await db.kvSet("ns", "e", "b", { ifRev: 0 })).toMatchObject({ ok: true, entry: { rev: 2, expiresAt: null } });
  });

  it("lists by prefix, deletes and clears", async () => {
    await db.kvSet("ns", "a/1", 1);
    await db.kvSet("ns", "a/2", 2);
    await db.kvSet("ns", "a%", 3);
    await db.kvSet("ns", "b", 4);
    expect((await db.kvList("ns", { prefix: "a/" })).map((e) => e.key)).toEqual(["a/1", "a/2"]);
    expect((await db.kvList("ns", { prefix: "a", limit: 2 })).length).toBe(2);
    expect(await db.kvDelete("ns", "b")).toBe(true);
    expect(await db.kvDelete("ns", "b")).toBe(false);
    expect(await db.kvClear("ns")).toBe(3);
  });

  it("delete and clear only count visible rows; expired rows stay for sweep", async () => {
    await db.kvSet("ns", "gone", 1, { ttl: 1 });
    await db.kvSet("ns", "gone2", 1, { ttl: 1 });
    await db.kvSet("ns", "live", 2);
    await db.kvSet("ns", "live2", 2, { ttl: 10 });
    clock += 1_000;
    expect(await db.kvDelete("ns", "gone")).toBe(false);
    expect(await db.kvClear("ns")).toBe(2);
    expect(await db.kvSweep()).toEqual([
      { ns: "ns", key: "gone", rev: 1 },
      { ns: "ns", key: "gone2", rev: 1 },
    ]);
  });

  it("rejects non-positive or sub-millisecond ttl", async () => {
    for (const ttl of [0, -1, 0.0009, Number.NaN, Infinity]) {
      await expect(db.kvSet("ns", "k", 1, { ttl })).rejects.toMatchObject({ name: "DbError", code: "invalid" });
    }
    expect(await db.kvGet("ns", "k")).toBeUndefined();
    expect(await db.kvSet("ns", "k", 1, { ttl: 0.001 })).toMatchObject({ ok: true, entry: { expiresAt: clock + 1 } });
  });

  it("kvList rejects a limit that is not a positive integer", async () => {
    await db.kvSet("ns", "a", 1);
    for (const limit of [0, -1, 1.5, Number.NaN]) {
      await expect(db.kvList("ns", { limit })).rejects.toMatchObject({ name: "DbError", code: "invalid" });
    }
    expect((await db.kvList("ns", { limit: 1 })).length).toBe(1);
  });
});

describe("jobs and runs", () => {
  it("upserts, reads, lists and deletes jobs with their runs", async () => {
    await db.jobUpsert(job("a"));
    await db.jobUpsert({ ...job("a"), schedule: "0 * * * *" });
    expect(await db.jobGet("a")).toEqual({ ...job("a"), schedule: "0 * * * *" });
    expect((await db.jobList()).map((j) => j.id)).toEqual(["a"]);
    await db.runClaim({ job_id: "a", scheduled_for: 1, attempt: 0, lease_tab: "t1", lease_until: clock + 10 });
    expect(await db.jobDelete("a")).toBe(true);
    expect(await db.runHistory("a", 10)).toEqual([]);
  });

  it("stores the command as canonical JSON and rejects non-JSON commands", async () => {
    await db.jobUpsert({ ...job("c"), command: '{ "z": 1, "a": [ 2 ] }' });
    expect((await db.jobGet("c"))?.command).toBe('{"a":[2],"z":1}');
    await expect(db.jobUpsert({ ...job("c"), command: "echo hi" })).rejects.toMatchObject({ code: "not-json" });
  });

  // Same-connection duplicate-key check only; cross-tab exclusion is the
  // sahpool exclusive lock plus the leader Web Lock, not runClaim.
  it("duplicate key claim rejected", async () => {
    await db.jobUpsert(job("j"));
    const claim = { job_id: "j", scheduled_for: 2_000_000, attempt: 0, lease_tab: "tab-a", lease_until: clock + 60_000 };
    const results = await Promise.all([db.runClaim(claim), db.runClaim({ ...claim, lease_tab: "tab-b" })]);
    expect(results).toEqual([true, false]);
    expect(await db.runClaim({ ...claim, attempt: 1 })).toBe(true);
    const history = await db.runHistory("j", 10);
    expect(history.map((r) => [r.attempt, r.lease_tab, r.status])).toEqual([
      [1, "tab-a", "running"],
      [0, "tab-a", "running"],
    ]);
    expect((await db.jobGet("j"))?.last_run).toBe(2_000_000);
  });

  it("duplicate key claim rejected in reverse order: loser leaves no row, job untouched", async () => {
    await db.jobUpsert(job("j"));
    const claim = { job_id: "j", scheduled_for: 2_000_000, attempt: 0, lease_tab: "tab-b", lease_until: clock + 60_000 };
    expect(await db.runClaim(claim)).toBe(true);
    const afterWin = await db.jobGet("j");
    expect(afterWin?.last_run).toBe(2_000_000);
    clock += 1_000;
    expect(await db.runClaim({ ...claim, lease_tab: "tab-a", lease_until: clock + 60_000 })).toBe(false);
    const history = await db.runHistory("j", 10);
    expect(history.map((r) => [r.attempt, r.lease_tab, r.started_at])).toEqual([[0, "tab-b", 1_000_000]]);
    expect(await db.jobGet("j")).toEqual(afterWin);
  });

  it("jobUpsert keeps last_run on update (runClaim owns it)", async () => {
    await db.jobUpsert(job("u"));
    await db.runClaim({ job_id: "u", scheduled_for: 3_000_000, attempt: 0, lease_tab: "t", lease_until: clock + 10 });
    await db.jobUpsert({ ...job("u"), last_run: null, schedule: "0 * * * *" });
    expect(await db.jobGet("u")).toMatchObject({ last_run: 3_000_000, schedule: "0 * * * *" });
    await db.jobUpsert({ ...job("u"), last_run: 1 });
    expect((await db.jobGet("u"))?.last_run).toBe(3_000_000);
  });

  it("lists expired-lease runs for recovery and settles them once", async () => {
    await db.jobUpsert(job("r"));
    await db.runClaim({ job_id: "r", scheduled_for: 1, attempt: 0, lease_tab: "t", lease_until: clock + 100 });
    await db.runClaim({ job_id: "r", scheduled_for: 2, attempt: 0, lease_tab: "t", lease_until: clock + 500 });
    clock += 100;
    expect(await db.runsExpired()).toEqual([]);
    clock += 1;
    expect((await db.runsExpired()).map((r) => r.scheduled_for)).toEqual([1]);
    const key = { job_id: "r", scheduled_for: 1, attempt: 0 };
    expect(await db.runSettle(key, { status: "interrupted" })).toBe(true);
    expect(await db.runSettle(key, { status: "failed" })).toBe(false);
    expect(await db.runsExpired()).toEqual([]);
    expect(await db.runSettle({ ...key, scheduled_for: 2 }, { status: "succeeded", exit_code: 0 })).toBe(true);
    const [settled] = await db.runHistory("r", 1);
    expect(settled).toMatchObject({ scheduled_for: 2, status: "succeeded", exit_code: 0, ended_at: clock });
  });
});

describe("events", () => {
  const event = (seq: number): RuntimeEvent => ({
    seq,
    at: 10 + seq,
    source: "store:flights",
    type: "store.written",
    data: { key: `k${seq}`, op: "set", rev: seq },
  });

  it("appends and reads a range by seq", async () => {
    await db.eventAppend([event(1), event(2), event(3)]);
    await db.eventAppend([event(4)]);
    expect(await db.eventRange({ limit: 10 })).toEqual([event(1), event(2), event(3), event(4)]);
    expect(await db.eventRange({ after: 1, limit: 2 })).toEqual([event(2), event(3)]);
    expect(await db.eventRange({ after: 0, limit: 10, types: ["job.fired"] })).toEqual([]);
    await expect(db.eventAppend([event(5), event(4)])).rejects.toMatchObject({ code: "duplicate" });
    expect((await db.eventRange({ after: 3, limit: 10 })).map((e) => e.seq)).toEqual([4]);
    expect(await db.eventPrune(2)).toBe(2);
    expect((await db.eventRange({ limit: 10 })).map((e) => e.seq)).toEqual([3, 4]);
  });
});

describe("migrations", () => {
  it("are idempotent", async () => {
    expect(await db.schemaVersion()).toBe(SCHEMA_VERSION);
    expect(await db.migrate()).toBe(SCHEMA_VERSION);
    expect(await db.migrate()).toBe(SCHEMA_VERSION);
    await db.kvSet("ns", "k", 1);
    expect(await db.migrate()).toBe(SCHEMA_VERSION);
    expect((await db.kvGet("ns", "k"))?.value).toBe(1);
    const second = await createMemoryDb({ now });
    expect(await second.schemaVersion()).toBe(SCHEMA_VERSION);
    await second.close();
  });

  it("reopening one connection keeps data and version", async () => {
    const raw = new (await loadSqlite()).oo1.DB(":memory:", "c");
    const first = openCore(raw, now);
    first.kvSet("ns", "k", "v");
    const again = openCore(raw, now);
    expect(again.migrate()).toBe(SCHEMA_VERSION);
    expect(again.schemaVersion()).toBe(SCHEMA_VERSION);
    expect(again.kvGet("ns", "k")?.value).toBe("v");
    raw.close();
  });

  it("rejects a schema newer than the code", async () => {
    const raw = new (await loadSqlite()).oo1.DB(":memory:", "c");
    const core = openCore(raw, now);
    raw.exec({ sql: "UPDATE meta SET value = ? WHERE key = 'schema_version'", bind: [String(SCHEMA_VERSION + 1)] });
    expect(() => core.migrate()).toThrow(expect.objectContaining({ name: "DbError", code: "invalid" }));
    expect(() => openCore(raw, now)).toThrow(/newer/);
    raw.close();
  });

  it("rejects calls after close", async () => {
    await db.close();
    await expect(db.kvGet("ns", "k")).rejects.toMatchObject({ code: "closed" });
  });
});
