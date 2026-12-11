import { beforeEach, describe, expect, it } from "vitest";
import { createMemoryDb, SCHEMA_VERSION, type Db } from "../../src/runtime/db/index.ts";
import { MIGRATIONS } from "../../src/runtime/db/schema.ts";
import { loadSqlite, openCore } from "../../src/runtime/db/sqlite.ts";
import type { JobRow } from "../../src/runtime/cron.ts";

let clock = 1_000_000;
const now = (): number => clock;
let db: Db;

beforeEach(async () => {
  clock = 1_000_000;
  db = await createMemoryDb({ now });
  await db.jobUpsert(job("a"));
  await db.jobUpsert(job("b"));
});

function job(id: string): JobRow {
  return {
    id,
    schedule: "* * * * *",
    tz: null,
    command: JSON.stringify({ argv: ["true"] }),
    catch_up: "false",
    max_retries: 2,
    backoff_ms: 30_000,
    timeout_ms: 600_000,
    trust: "agent",
    grants: null,
    next_run: null,
    last_run: null,
    status: "active",
    retries: 0,
    missed: 0,
    skipped: 0,
    updated_at: clock,
  };
}

/** Claim then settle one run through the outbox; returns its outbox key. */
async function settle(jobId: string, at: number, status: "succeeded" | "failed" = "succeeded", attempt = 0): Promise<string> {
  const key = { job_id: jobId, scheduled_for: at, attempt };
  expect(await db.runClaim({ ...key, lease_tab: "t", lease_until: clock + 30_000 })).toBe(true);
  clock += 10;
  expect(await db.outboxAppendInSettle(key, { status, exit_code: status === "succeeded" ? 0 : 1 })).toBe(true);
  return `${jobId}|${at}|${attempt}`;
}

describe("outbox", () => {
  it("appends a row in the same call that settles, only for a confirmed settle", async () => {
    const key = await settle("a", 60_000);
    expect(await db.outboxStats()).toMatchObject({ rows: 1, runs: 1, failures: 0 });
    const [row] = await db.outboxBatch(10, 65_536, clock);
    expect(row).toMatchObject({ key, kind: "run", job_id: "a", scheduled_for: 60_000, attempt: 0, status: "succeeded", exit_code: 0, count: 1, tries: 0 });
    expect(row?.duration_ms).toBe(10);
    expect((await db.runHistory("a", 1))[0]).toMatchObject({ status: "succeeded" });
    // Settling again is not confirmed (no longer running): no second row.
    expect(await db.outboxAppendInSettle({ job_id: "a", scheduled_for: 60_000, attempt: 0 }, { status: "failed" })).toBe(false);
    expect((await db.outboxStats()).rows).toBe(1);
  });

  it("an invalid settle writes neither the run nor the outbox", async () => {
    const key = { job_id: "a", scheduled_for: 1, attempt: 0 };
    await db.runClaim({ ...key, lease_tab: "t", lease_until: 5 });
    await expect(db.outboxAppendInSettle(key, { status: "succeeded", exit_code: 0 }, -1)).rejects.toMatchObject({ code: "invalid" });
    expect((await db.runHistory("a", 1))[0]?.status).toBe("running");
    expect((await db.outboxStats()).rows).toBe(0);
  });

  it("batches by limit, bytes and next_try_at, oldest first", async () => {
    const keys = [];
    for (let i = 0; i < 5; i++) keys.push(await settle("a", i * 60_000));
    expect((await db.outboxBatch(3, 65_536, clock)).map((r) => r.key)).toEqual(keys.slice(0, 3));
    const one = JSON.stringify((await db.outboxBatch(1, 65_536, clock))[0]).length;
    expect((await db.outboxBatch(10, one * 2 + 1, clock)).length).toBe(2);
    // A byte cap below one row still returns one row, so a batch always makes progress.
    expect((await db.outboxBatch(10, 1, clock)).length).toBe(1);
    await db.outboxDefer(keys.slice(0, 2), clock + 1_000);
    expect((await db.outboxBatch(10, 65_536, clock)).map((r) => r.key)).toEqual(keys.slice(2));
    expect((await db.outboxBatch(10, 65_536, clock + 1_000)).length).toBe(5);
    expect((await db.outboxBatch(10, 65_536, clock + 1_000))[0]?.tries).toBe(1);
    expect((await db.outboxStats()).nextTryAt).toBe(clock + 1_000);
  });

  it("ack deletes only the given keys and ignores unknown ones", async () => {
    const k1 = await settle("a", 1);
    const k2 = await settle("a", 2);
    expect(await db.outboxAck([k1, "nope|1|0"])).toBe(1);
    expect((await db.outboxBatch(10, 65_536, clock)).map((r) => r.key)).toEqual([k2]);
    expect(await db.outboxAck([])).toBe(0);
  });

  it("compacts succeeded rows into one summary per job above maxQueue and keeps failures", async () => {
    for (let i = 1; i <= 6; i++) await settle("a", i);
    await settle("b", 7);
    const f1 = await settle("a", 8, "failed");
    expect(await db.outboxCompact(10)).toEqual({ compacted: 0, dropped: 0 });
    expect(await db.outboxCompact(4)).toEqual({ compacted: 5, dropped: 0 });
    const rows = await db.outboxBatch(100, 1 << 20, clock);
    expect(rows.length).toBe(3);
    const summary = rows.find((r) => r.kind === "summary" && r.job_id === "a");
    expect(summary).toMatchObject({ count: 6, scheduled_for: 1, last_scheduled_for: 6, status: "succeeded" });
    expect(rows.find((r) => r.key === f1)).toMatchObject({ status: "failed", kind: "run" });
    expect(await db.outboxStats()).toMatchObject({ rows: 3, runs: 8, failures: 1 });
  });

  it("drops the oldest rows only beyond 2x maxQueue", async () => {
    for (let i = 1; i <= 5; i++) await settle("a", i, "failed");
    expect(await db.outboxCompact(3)).toEqual({ compacted: 0, dropped: 0 });
    expect(await db.outboxCompact(2)).toEqual({ compacted: 0, dropped: 1 });
    expect((await db.outboxBatch(10, 65_536, clock)).map((r) => r.scheduled_for)).toEqual([2, 3, 4, 5]);
  });
});

describe("migration v3", () => {
  it("upgrades a v2 database with data in place, idempotently", async () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(3);
    const raw = new (await loadSqlite()).oo1.DB(":memory:", "c");
    raw.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    raw.exec(MIGRATIONS[0]!);
    raw.exec(MIGRATIONS[1]!);
    raw.exec("INSERT INTO meta (key, value) VALUES ('schema_version', '2')");
    raw.exec("INSERT INTO jobs (id, schedule, command, status, updated_at, missed) VALUES ('old', '* * * * *', '{\"argv\":[\"true\"]}', 'active', 1, 4)");
    raw.exec("INSERT INTO runs (job_id, scheduled_for, attempt, status, retry_at) VALUES ('old', 1, 0, 'running', NULL)");
    const core = openCore(raw, now);
    expect(core.schemaVersion()).toBe(SCHEMA_VERSION);
    expect(core.jobGet("old")?.missed).toBe(4);
    expect(core.outboxStats().rows).toBe(0);
    expect(core.outboxAppendInSettle({ job_id: "old", scheduled_for: 1, attempt: 0 }, { status: "succeeded", exit_code: 0 })).toBe(true);
    expect(core.migrate()).toBe(SCHEMA_VERSION);
    const again = openCore(raw, now);
    expect(again.outboxStats().rows).toBe(1);
    expect(again.jobGet("old")?.missed).toBe(4);
    raw.close();
  });
});

describe("migration v4 (SEC-b)", () => {
  it("upgrades a v3 database: existing jobs become ungranted agents; idempotent", async () => {
    expect(SCHEMA_VERSION).toBe(4);
    const raw = new (await loadSqlite()).oo1.DB(":memory:", "c");
    raw.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    for (const sql of MIGRATIONS.slice(0, 3)) raw.exec(sql);
    raw.exec("INSERT INTO meta (key, value) VALUES ('schema_version', '3')");
    raw.exec("INSERT INTO jobs (id, schedule, command, status, updated_at, missed) VALUES ('old', '* * * * *', '{\"argv\":[\"true\"]}', 'active', 1, 2)");
    const core = openCore(raw, now);
    expect(core.schemaVersion()).toBe(4);
    expect(core.jobGet("old")).toMatchObject({ trust: "agent", grants: null, missed: 2 });
    core.jobUpsert({ ...core.jobGet("old")!, trust: "app", grants: JSON.stringify({ store: ["a"] }) });
    expect(core.migrate()).toBe(4);
    const again = openCore(raw, now);
    expect(again.jobGet("old")).toMatchObject({ trust: "app", grants: '{"store":["a"]}', missed: 2 });
    raw.close();
  });
});
