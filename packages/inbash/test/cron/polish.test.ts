import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { toCommand } from "../../src/core/command.ts";
import { createMemoryDb } from "../../src/runtime/db/index.ts";
import type { Db } from "../../src/runtime/db/index.ts";
import { loadSqlite } from "../../src/runtime/db/sqlite.ts";
import { createTestGuest } from "../../src/testing/index.ts";
import type { TestGuest } from "../../src/testing/index.ts";
import { createTab } from "./helpers.ts";
import type { Tab, TabOptions } from "./helpers.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (iso: string): number => Date.parse(iso);
const SEARCH = "node /app/search.js";
const HANG = "sleep infinity";

let db: Db;
const tabs: Tab[] = [];

beforeAll(async () => {
  await loadSqlite();
});

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(at("2026-01-01T00:01:00Z"));
  db = await createMemoryDb();
});

afterEach(async () => {
  for (const tab of tabs.splice(0)) tab.cron.close();
  vi.useRealTimers();
  await db.close();
});

function guest(): TestGuest {
  const g = createTestGuest();
  g.script(toCommand(SEARCH), { stdout: "ok\n", durationMs: 100 });
  g.script(toCommand(HANG), { hang: true });
  return g;
}

async function tab(id: string, options?: TabOptions): Promise<Tab> {
  const t = createTab(db, id, guest(), options);
  tabs.push(t);
  await t.cron.open();
  return t;
}

function reload(t: Tab): void {
  t.kill();
  tabs.splice(tabs.indexOf(t), 1);
}

const advance = (ms: number): Promise<void> => vi.advanceTimersByTimeAsync(ms).then(() => undefined);
type FiredData = { scheduledFor: number; attempt: number; reason: string };
const retries = (t: Tab, slot: number): FiredData[] =>
  t.events("job.fired").map((e) => e.data as FiredData).filter((d) => d.reason === "retry" && d.scheduledFor === slot);

describe("C-polish R1 claim won while closing, maxRetries 0", () => {
  it("is settled interrupted with retry_at and retried by the next leader despite the attempt cap", async () => {
    let t!: Tab;
    t = await tab("a", {
      db: (inner) => ({
        ...inner,
        runClaim: async (claim) => {
          const won = await inner.runClaim(claim);
          t.cron.close();
          return won;
        },
      }),
    });
    await t.cron.controller.register({ id: "flight-search", schedule: "*/5 * * * *", command: SEARCH, maxRetries: 0 });
    await advance(4 * MIN);
    const slot = at("2026-01-01T00:05:00Z");
    const row = (await db.runHistory("flight-search", 5))[0]!;
    expect([row.attempt, row.status, row.process_id]).toEqual([0, "interrupted", null]);
    expect(row.retry_at).toBe(slot);
    tabs.splice(tabs.indexOf(t), 1);
    const b = await tab("b");
    await advance(1_000);
    expect(retries(b, slot)).toEqual([expect.objectContaining({ attempt: 1 })]);
    expect((await db.runHistory("flight-search", 5)).map((r) => [r.attempt, r.status])).toEqual([
      [1, "succeeded"],
      [0, "interrupted"],
    ]);
  });

  it("a failed run with maxRetries 0 is still not retried", async () => {
    const a = await tab("a");
    await a.cron.controller.register({ id: "flaky", schedule: "0 * * * *", command: "false", maxRetries: 0 });
    await advance(59 * MIN + 1_000);
    reload(a);
    const b = await tab("b");
    await advance(MIN);
    expect(retries(b, at("2026-01-01T01:00:00Z"))).toEqual([]);
  });
});

describe("C-polish R2 retry age bound", () => {
  it("a retry older than 24 h is dropped", async () => {
    const a = await tab("a");
    await a.cron.controller.register({ id: "flaky", schedule: "0 0 1 1 *", command: "false", maxRetries: 1, backoffMs: 5 * MIN });
    await a.cron.controller.get("flaky")!.run();
    await advance(1_000);
    const failed = (await db.runHistory("flaky", 5))[0]!;
    expect([failed.attempt, failed.status]).toEqual([0, "failed"]);
    reload(a);
    await advance(25 * HOUR);
    const b = await tab("b");
    await advance(MIN);
    expect(retries(b, failed.scheduled_for)).toEqual([]);
    expect(await db.runsPendingRetry(Date.now())).toEqual([]);
  });

  it("a retry younger than 24 h still runs after a reload", async () => {
    const a = await tab("a");
    await a.cron.controller.register({ id: "flaky", schedule: "0 0 1 1 *", command: "false", maxRetries: 1, backoffMs: 5 * MIN });
    await a.cron.controller.get("flaky")!.run();
    await advance(1_000);
    const failed = (await db.runHistory("flaky", 5))[0]!;
    reload(a);
    await advance(23 * HOUR);
    const b = await tab("b");
    await advance(MIN);
    expect(retries(b, failed.scheduled_for)).toHaveLength(1);
  });

  it("pausing after the failure drops the pending retry (resume does not revive it)", async () => {
    const a = await tab("a");
    const job = await a.cron.controller.register({ id: "flaky", schedule: "0 * * * *", command: "false", maxRetries: 1, backoffMs: 5 * MIN });
    await advance(59 * MIN + 1_000); // 01:00 fails, retry due 01:05
    const slot = at("2026-01-01T01:00:00Z");
    await job.pause("x");
    await advance(MIN);
    await job.resume("x");
    await advance(20 * MIN);
    expect(retries(a, slot)).toEqual([]);
    reload(a);
    const b = await tab("b");
    await advance(MIN);
    expect(retries(b, slot)).toEqual([]);
  });
});

describe("C-polish R3", () => {
  it("two tabs racing a retry claim: exactly one wins", async () => {
    const a = await tab("a");
    await a.cron.controller.register({ id: "flaky", schedule: "0 * * * *", command: "false", maxRetries: 1, backoffMs: 5 * MIN });
    const b = await tab("b");
    await advance(59 * MIN + 1_000); // 01:00 fails in one tab, retry due 01:05
    const slot = at("2026-01-01T01:00:00Z");
    await advance(5 * MIN);
    expect([...retries(a, slot), ...retries(b, slot)]).toHaveLength(1);
    expect((await db.runHistory("flaky", 10)).filter((r) => r.scheduled_for === slot).map((r) => r.attempt)).toEqual([1, 0]);
  });

  it("cancel then reload: the run stays failed and is never revived", async () => {
    const a = await tab("a");
    const job = await a.cron.controller.register({ id: "crawl", schedule: "*/5 * * * *", command: HANG, maxRetries: 2 });
    await advance(4 * MIN);
    await job.cancel("bye");
    await advance(0);
    const row = (await db.runHistory("crawl", 5))[0]!;
    expect([row.status, row.retry_at]).toEqual(["failed", null]);
    reload(a);
    await advance(2 * MIN);
    const b = await tab("b");
    await advance(30 * MIN);
    expect(b.events("job.fired")).toEqual([]);
    expect(b.events("job.recovered")).toEqual([]);
    expect(b.cron.controller.get("crawl")!.inspect().status).toBe("cancelled");
    expect((await db.runHistory("crawl", 5)).map((r) => [r.attempt, r.status])).toEqual([[0, "failed"]]);
  });

  it("a scheduled fire dropped behind a long run emits job.missed ran:0", async () => {
    const a = await tab("a");
    await a.cron.controller.register({ id: "crawl", schedule: "* * * * *", command: HANG, timeoutMs: HOUR });
    await advance(3 * MIN); // 00:02 runs, 00:03 waits, 00:04 is dropped
    expect(a.events("job.missed").map((e) => e.data)).toContainEqual({ count: 1, firstAt: at("2026-01-01T00:04:00Z"), lastAt: at("2026-01-01T00:04:00Z"), ran: 0 });
    expect(a.cron.controller.get("crawl")!.inspect().detail.missed).toBeGreaterThanOrEqual(1);
  });

  it("heartbeat renew returning false emits job.lease-lost {job, run}", async () => {
    const a = await tab("a", { db: (inner) => ({ ...inner, runRenewLease: async () => false }) });
    const job = await a.cron.controller.register({ id: "crawl", schedule: "*/5 * * * *", command: HANG, timeoutMs: HOUR });
    await advance(4 * MIN);
    const run = job.inspect().detail.activeRun;
    expect(run).not.toBeNull();
    await advance(30_000);
    const lost = a.events("job.lease-lost").map((e) => e.data);
    expect(lost).toEqual([{ job: "crawl", run }]);
  });
});

describe("C-polish R5 counter write errors", () => {
  it("go to onError instead of being swallowed", async () => {
    const errors: unknown[] = [];
    const boom = new Error("counter write failed");
    const a = await tab("a", {
      onError: (e) => errors.push(e),
      db: (inner) => ({
        ...inner,
        jobAddCounters: async () => {
          throw boom;
        },
      }),
    });
    await a.cron.controller.register({ id: "crawl", schedule: "* * * * *", command: HANG, timeoutMs: HOUR });
    await advance(3 * MIN);
    expect(errors).toContain(boom);
    expect(a.events("job.missed").length).toBeGreaterThan(0);
  });
});
