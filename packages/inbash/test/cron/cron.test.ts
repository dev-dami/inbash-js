import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { toCommand } from "../../src/core/command.ts";
import { createMemoryDb } from "../../src/runtime/db/index.ts";
import type { Db } from "../../src/runtime/db/index.ts";
import { loadSqlite } from "../../src/runtime/db/sqlite.ts";
import { createTestGuest } from "../../src/testing/index.ts";
import type { TestGuest } from "../../src/testing/index.ts";
import { createTab } from "./helpers.ts";
import type { Tab, TabOptions } from "./helpers.ts";
import type { ExecController } from "../../src/runtime/process.ts";

const MIN = 60_000;
const at = (iso: string): number => Date.parse(iso);
const SEARCH = "node /app/search.js";
const HANG = "sleep infinity";

let db: Db;
const tabs: Tab[] = [];

beforeAll(async () => {
  await loadSqlite(); // load wasm before timers are faked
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

/** "Reload": the tab is gone; its rows stay as they were. */
function reload(t: Tab): void {
  t.kill();
  tabs.splice(tabs.indexOf(t), 1);
}

const fired = (t: Tab): number[] => t.events("job.fired").map((e) => (e.data as { scheduledFor: number }).scheduledFor);
const advance = (ms: number): Promise<void> => vi.advanceTimersByTimeAsync(ms).then(() => undefined);

describe("runtime.cron", () => {
  it("spec DX: register goes through dispatch and */5 fires at the right instants", async () => {
    const t = await tab("a");
    const job = await t.cron.controller.register({ id: "flight-search", schedule: "*/5 * * * *", command: SEARCH, catchUp: true });
    expect(job.id).toBe("job:flight-search");
    expect(job.inspect().status).toBe("running");
    expect(job.inspect().detail.nextRun).toBe(at("2026-01-01T00:05:00Z"));
    const dispatched = t.events("op.dispatched").map((e) => (e.data as { envelope: { op: { op: string } } }).envelope.op.op);
    expect(dispatched).toContain("cron.register");

    await advance(4 * MIN - 1);
    expect(fired(t)).toEqual([]);
    await advance(1);
    expect(fired(t)).toEqual([at("2026-01-01T00:05:00Z")]);
    await advance(5 * MIN);
    expect(fired(t)).toEqual([at("2026-01-01T00:05:00Z"), at("2026-01-01T00:10:00Z")]);

    await advance(1_000); // runs take 100 ms
    const history = await job.history();
    expect(history.map((r) => [r.scheduled_for, r.status])).toEqual([
      [at("2026-01-01T00:10:00Z"), "succeeded"],
      [at("2026-01-01T00:05:00Z"), "succeeded"],
    ]);
    expect(t.events("job.settled")).toHaveLength(2);
    expect(job.inspect().detail.lastRun).toBe(at("2026-01-01T00:10:00Z"));
    expect(job.inspect().detail.activeRun).toBeNull();
    const execs = t.events("op.dispatched").map((e) => (e.data as { envelope: { op: { op: string; spec?: { parent?: string } } } }).envelope.op).filter((o) => o.op === "exec");
    expect(execs).toHaveLength(2);
    expect(execs.every((o) => o.spec?.parent === "job:flight-search")).toBe(true);
    const runs = t.events("job.fired").map((e) => (e.data as { run: string }).run);
    expect(history.map((r) => r.process_id).sort()).toEqual([...runs].sort());
    expect(runs.every((id) => t.state.get(id as never)!.inspect().parent === "job:flight-search")).toBe(true);
  });

  it("rejects a job whose grants name a reserved `__` store namespace", async () => {
    const t = await tab("a");
    await expect(t.cron.controller.register({ id: "bad", schedule: "*/5 * * * *", command: SEARCH, grants: { store: ["__outbox"] } })).rejects.toThrow();
    expect(t.cron.controller.get("bad")).toBeUndefined();
  });

  it("SEC-b: fires run with the job's trust and grants (default agent, none), persisted and exported", async () => {
    const t = await tab("a");
    const grants = { store: ["flights"], net: ["https://api.example.com"] };
    await t.cron.controller.register({ id: "granted", schedule: "*/5 * * * *", command: SEARCH, grants });
    await t.cron.controller.register({ id: "plain", schedule: "*/5 * * * *", command: SEARCH });
    await t.cron.controller.register({ id: "root", schedule: "*/5 * * * *", command: SEARCH, trust: "app" });
    await advance(5 * MIN + 1_000);
    type ExecOp = { op: string; spec?: { parent?: string; trust?: string; grants?: unknown } };
    const execs = t.events("op.dispatched").map((e) => (e.data as { envelope: { op: ExecOp } }).envelope.op).filter((o) => o.op === "exec");
    const by = (job: string) => execs.find((o) => o.spec?.parent === `job:${job}`)?.spec;
    expect(by("granted")).toMatchObject({ trust: "agent", grants });
    expect(by("plain")).toMatchObject({ trust: "agent" });
    expect(by("plain")).not.toHaveProperty("grants");
    expect(by("root")).toMatchObject({ trust: "app" });
    expect((await db.jobGet("granted"))).toMatchObject({ trust: "agent", grants: JSON.stringify(grants) });
    const exported = await t.cron.controller.export();
    expect(exported.find((j) => j.id === "granted")).toMatchObject({ trust: "agent", grants });
    expect(exported.find((j) => j.id === "plain")).not.toHaveProperty("grants");
    // A grants change is a spec change (job.updated) and applies to the next fire.
    await t.cron.controller.register({ id: "granted", schedule: "*/5 * * * *", command: SEARCH, grants: { store: ["other"] } });
    expect((await db.jobGet("granted"))?.grants).toBe(JSON.stringify({ store: ["other"] }));
  });

  it("two schedulers on one db never double-fire a slot", async () => {
    const a = await tab("a");
    await a.cron.controller.register({ id: "flight-search", schedule: "*/5 * * * *", command: SEARCH });
    const b = await tab("b");
    expect(b.cron.controller.get("flight-search")).toBeDefined();
    await advance(15 * MIN);
    const all = [...fired(a), ...fired(b)].sort();
    expect(all).toEqual([at("2026-01-01T00:05:00Z"), at("2026-01-01T00:10:00Z"), at("2026-01-01T00:15:00Z")]);
    expect(await db.runHistory("flight-search", 10)).toHaveLength(3);
  });

  it("restored machine: open({ restored }) interrupts another tab's live run at once, before its lease expires", async () => {
    const a = await tab("a");
    await a.cron.controller.register({ id: "crawl", schedule: "*/5 * * * *", command: HANG, maxRetries: 1, timeoutMs: 10 * MIN });
    await advance(4 * MIN);
    const slot = at("2026-01-01T00:05:00Z");
    expect((await db.runHistory("crawl", 5))[0]).toMatchObject({ scheduled_for: slot, attempt: 0, status: "running", lease_tab: "a" });
    reload(a);

    // A plain reopen inside the lease leaves the run alone (its tab might still be alive).
    const b = createTab(db, "b", guest());
    tabs.push(b);
    await b.cron.open();
    expect(b.events("job.recovered")).toEqual([]);
    reload(b);

    // After a snapshot restore + REAP no process of a previous machine survives.
    const c = createTab(db, "c", guest());
    tabs.push(c);
    await c.cron.open({ restored: true });
    expect(c.events("job.recovered").map((e) => e.data)).toEqual([{ scheduledFor: slot, outcome: "retry" }]);
    expect((await db.runHistory("crawl", 5)).map((r) => [r.attempt, r.status, r.lease_tab])).toEqual([
      [1, "running", "c"],
      [0, "interrupted", "a"],
    ]);
  });

  it("reload recovery: expired lease -> interrupted + retry, then failed past the limit", async () => {
    const a = await tab("a");
    await a.cron.controller.register({ id: "crawl", schedule: "*/5 * * * *", command: HANG, maxRetries: 1, timeoutMs: MIN });
    await advance(4 * MIN);
    const slot = at("2026-01-01T00:05:00Z");
    expect((await db.runHistory("crawl", 5))[0]).toMatchObject({ scheduled_for: slot, attempt: 0, status: "running", lease_tab: "a" });
    reload(a);

    await advance(2 * MIN); // past timeout + lease margin
    const b = await tab("b");
    const recovered = b.events("job.recovered").map((e) => e.data);
    expect(recovered).toEqual([{ scheduledFor: slot, outcome: "retry" }]);
    const runs = await db.runHistory("crawl", 5);
    expect(runs.map((r) => [r.scheduled_for, r.attempt, r.status])).toEqual([
      [slot, 1, "running"],
      [slot, 0, "interrupted"],
    ]);
    expect(b.cron.controller.get("crawl")!.inspect().detail.retries).toBe(1);
    expect((await db.jobGet("crawl"))!.retries).toBe(1);
    expect(b.events("job.fired").map((e) => e.data)).toContainEqual(expect.objectContaining({ scheduledFor: slot, attempt: 1, reason: "retry" }));
    reload(b);

    vi.setSystemTime(Date.now()); // stay before the next slot is irrelevant: recovery runs first
    await advance(2 * MIN);
    const c = await tab("c");
    expect(c.events("job.recovered").map((e) => e.data)).toContainEqual({ scheduledFor: slot, outcome: "failed" });
    const last = (await db.runHistory("crawl", 10)).filter((r) => r.scheduled_for === slot);
    expect(last.map((r) => [r.attempt, r.status])).toEqual([
      [1, "failed"],
      [0, "interrupted"],
    ]);
  });

  describe("catch-up after a 1 h gap", () => {
    const cases = [
      { policy: false, runs: 0 },
      { policy: true, runs: 1 },
      { policy: { max: 3 }, runs: 3 },
    ] as const;
    for (const { policy, runs } of cases) {
      it(`catchUp ${JSON.stringify(policy)} -> ${runs} run(s)`, async () => {
        const a = await tab("a");
        await a.cron.controller.register({ id: "flight-search", schedule: "*/5 * * * *", command: SEARCH, catchUp: policy });
        reload(a);
        vi.setSystemTime(at("2026-01-01T01:02:00Z")); // tab closed 00:01 -> 01:02: 12 fires missed (00:05..01:00)
        const b = await tab("b");
        await advance(10_000); // catch-up runs are sequential and take 100 ms each
        const rows = await db.runHistory("flight-search", 50);
        expect(rows).toHaveLength(runs);
        expect(rows.every((r) => r.status === "succeeded")).toBe(true);
        const missed = b.events("job.missed").map((e) => e.data);
        expect(missed).toEqual([{ count: 12, firstAt: at("2026-01-01T00:05:00Z"), lastAt: at("2026-01-01T01:00:00Z"), ran: runs }]);
        const job = b.cron.controller.get("flight-search")!;
        expect(job.inspect().detail.missed).toBe(12 - runs);
        expect(job.inspect().detail.nextRun).toBe(at("2026-01-01T01:05:00Z"));
        if (runs === 3) expect(rows.map((r) => r.scheduled_for).sort()).toEqual([at("2026-01-01T00:50:00Z"), at("2026-01-01T00:55:00Z"), at("2026-01-01T01:00:00Z")]);
        if (runs > 0) expect(b.events("job.fired").every((e) => (e.data as { reason: string }).reason === "catch-up")).toBe(true);
        expect((await db.jobGet("flight-search"))!.missed).toBe(12 - runs);
        reload(b);
        const c = await tab("c");
        expect(c.cron.controller.get("flight-search")!.inspect().detail.missed).toBe(12 - runs);
      });
    }
  });

  it("pause -> fires become skipped -> resume does not catch them up", async () => {
    const t = await tab("a");
    const job = await t.cron.controller.register({ id: "flight-search", schedule: "*/5 * * * *", command: SEARCH, catchUp: true });
    await advance(MIN); // 00:02
    const paused = await job.pause();
    expect(paused.status).toBe("paused");
    expect((await db.jobGet("flight-search"))!.status).toBe("paused");
    await advance(30 * MIN); // 00:32: 00:05..00:30 came due while paused
    expect(fired(t)).toEqual([]);
    const resumed = await job.resume();
    expect(resumed.status).toBe("running");
    await advance(MIN); // 00:33
    expect(fired(t)).toEqual([]);
    expect(job.inspect().detail.skipped).toBe(6);
    expect(job.inspect().detail.nextRun).toBe(at("2026-01-01T00:35:00Z"));
    const rows = await db.runHistory("flight-search", 50);
    expect(rows).toHaveLength(6);
    expect(rows.every((r) => r.status === "skipped")).toBe(true);
    expect(t.events("job.missed")).toEqual([]);
    expect(t.events("job.skipped").map((e) => e.data)).toEqual(
      [5, 10, 15, 20, 25, 30].map((m) => ({ job: "flight-search", scheduledFor: at(`2026-01-01T00:${String(m).padStart(2, "0")}:00Z`) })),
    );
    expect((await db.jobGet("flight-search"))!.skipped).toBe(6);
    await advance(2 * MIN); // 00:35
    expect(fired(t)).toEqual([at("2026-01-01T00:35:00Z")]);
    const controls = t.events("op.dispatched").map((e) => (e.data as { envelope: { op: { op: string; verb?: string } } }).envelope.op);
    expect(controls).toContainEqual({ op: "control", verb: "pause", target: "job:flight-search" });
    reload(t);
    const b = await tab("b");
    expect(b.cron.controller.get("flight-search")!.inspect().detail.skipped).toBe(6);
  });

  it("cancel retires the job (row kept) and cascades to the active run", async () => {
    const t = await tab("a");
    const job = await t.cron.controller.register({ id: "crawl", schedule: "*/5 * * * *", command: HANG });
    await advance(4 * MIN);
    const run = job.inspect().detail.activeRun;
    expect(run).not.toBeNull();
    const done = await job.cancel("bye");
    expect(done.status).toBe("cancelled");
    await advance(0);
    expect(t.state.get(run!)!.inspect().status).toMatch(/cancelled|failed/);
    expect(t.guest.signals()).toContainEqual({ id: run!.slice("process:".length), signal: "TERM" });
    expect((await db.jobGet("crawl"))!.status).toBe("cancelled");
    expect((await db.runHistory("crawl", 5))[0]!.status).not.toBe("running");
    await advance(20 * MIN);
    expect(fired(t)).toHaveLength(1);
    expect(t.cron.controller.list().map((j) => j.inspect().status)).toEqual(["cancelled"]);
  });

  it("register with the same id updates the schedule and revives a retired job", async () => {
    const t = await tab("a");
    const first = await t.cron.controller.register({ id: "flight-search", schedule: "*/5 * * * *", command: SEARCH });
    const second = await t.cron.controller.register({ id: "flight-search", schedule: "0 * * * *", command: SEARCH, catchUp: { max: 2 } });
    expect(second.id).toBe(first.id);
    expect(second.inspect().detail.schedule).toBe("0 * * * *");
    expect(second.inspect().detail.nextRun).toBe(at("2026-01-01T01:00:00Z"));
    expect((await db.jobGet("flight-search"))!.schedule).toBe("0 * * * *");
    expect(t.events("job.updated").map((e) => e.data)).toEqual([{ job: "flight-search", schedule: "0 * * * *", catchUp: { max: 2 } }]);
    expect(t.events("controller.transition").filter((e) => (e.data as { verb: string | null }).verb === null)).toEqual([]);
    await t.cron.controller.register({ id: "flight-search", schedule: "0 * * * *", command: SEARCH, catchUp: { max: 2 } });
    expect(t.events("job.updated")).toHaveLength(1); // same spec: no event
    await advance(30 * MIN);
    expect(fired(t)).toEqual([]);

    await second.cancel();
    const revived = await t.cron.controller.register({ id: "flight-search", schedule: "*/5 * * * *", command: SEARCH });
    expect(revived.inspect().status).toBe("running");
    expect(revived.id).toBe("job:flight-search");
    expect(t.cron.controller.get("flight-search")).toBe(revived);
    expect((await db.jobGet("flight-search"))!.status).toBe("active");
    expect(await t.cron.controller.export()).toEqual([
      { id: "flight-search", schedule: "*/5 * * * *", command: toCommand(SEARCH), catchUp: false, maxRetries: 2, backoffMs: 30_000, timeoutMs: 600_000, trust: "agent" },
    ]);
  });

  it("timezone: 09:00 New York fires at the right UTC instants across DST", async () => {
    vi.setSystemTime(at("2026-03-07T12:00:00Z"));
    const t = await tab("a");
    const job = await t.cron.controller.register({ id: "daily", schedule: "0 9 * * *", tz: "America/New_York", command: SEARCH });
    expect(job.inspect().detail.nextRun).toBe(at("2026-03-07T14:00:00Z"));
    await advance(26 * 60 * MIN);
    expect(fired(t)).toEqual([at("2026-03-07T14:00:00Z"), at("2026-03-08T13:00:00Z")]);
  });

  it("manual run goes through dispatch and resolves with the process snapshot", async () => {
    const t = await tab("a");
    const job = await t.cron.controller.register({ id: "flight-search", schedule: "*/5 * * * *", command: SEARCH }, { start: false });
    expect(job.inspect().status).toBe("idle");
    const proc = await job.run();
    expect(proc.kind).toBe("process");
    expect(proc.parent).toBe("job:flight-search");
    expect(t.events("job.fired").map((e) => (e.data as { reason: string }).reason)).toEqual(["manual"]);
    expect(t.events("op.dispatched").map((e) => (e.data as { envelope: { op: { op: string } } }).envelope.op.op)).toContain("cron.run");
    const reg = t.events("op.dispatched").map((e) => (e.data as { envelope: { op: { op: string; start?: boolean } } }).envelope.op).find((o) => o.op === "cron.register");
    expect(reg?.start).toBe(false);
    expect((await db.jobGet("flight-search"))!.status).toBe("idle");
    await advance(10 * MIN);
    expect(t.events("job.fired")).toHaveLength(1);
    reload(t);
    const b = await tab("b");
    expect(b.cron.controller.get("flight-search")!.inspect().status).toBe("idle");
    await advance(10 * MIN);
    expect(b.events("job.fired")).toEqual([]);
  });

  describe("checker fixes", () => {
    it("a run that finishes after the scheduler closed is settled; the next leader does not re-run it", async () => {
      const a = await tab("a");
      await a.cron.controller.register({ id: "flight-search", schedule: "*/5 * * * *", command: SEARCH, timeoutMs: MIN });
      await advance(4 * MIN); // 00:05 fires; the run takes 100 ms
      const slot = at("2026-01-01T00:05:00Z");
      expect(fired(a)).toEqual([slot]);
      a.cron.close(); // leadership lost mid-run; the process keeps going
      await advance(1_000);
      expect((await db.runHistory("flight-search", 5)).map((r) => [r.scheduled_for, r.attempt, r.status])).toEqual([[slot, 0, "succeeded"]]);
      await advance(2 * MIN); // well past the lease
      const b = await tab("b");
      await advance(1_000);
      expect(b.events("job.recovered")).toEqual([]);
      expect(fired(b).filter((s) => s === slot)).toEqual([]);
    });

    it("a claim won as the scheduler closes is settled interrupted, not left running", async () => {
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
      await t.cron.controller.register({ id: "flight-search", schedule: "*/5 * * * *", command: SEARCH });
      await advance(4 * MIN);
      expect(fired(t)).toEqual([]);
      expect((await db.runHistory("flight-search", 5)).map((r) => r.status)).toEqual(["interrupted"]);
      tabs.splice(tabs.indexOf(t), 1);
      const b = await tab("b");
      await advance(1_000);
      const slot = at("2026-01-01T00:05:00Z");
      expect(b.events("job.fired").map((e) => e.data)).toEqual([expect.objectContaining({ scheduledFor: slot, attempt: 1, reason: "retry" })]);
      expect((await db.runHistory("flight-search", 5)).map((r) => [r.attempt, r.status])).toEqual([
        [1, "succeeded"],
        [0, "interrupted"],
      ]);
    });

    it("heartbeat: a live run past its original lease is never recovered by another tab", async () => {
      const a = await tab("a");
      await a.cron.controller.register({ id: "crawl", schedule: "0 * * * *", command: HANG, timeoutMs: 120 * MIN });
      await advance(59 * MIN); // 01:00 fires
      const slot = at("2026-01-01T01:00:00Z");
      expect(fired(a)).toEqual([slot]);
      const first = (await db.runHistory("crawl", 5))[0]!.lease_until!;
      await advance(10 * MIN); // far past the first lease (30 s)
      expect(Date.now()).toBeGreaterThan(first);
      const b = await tab("b");
      await advance(5 * MIN);
      expect(b.events("job.recovered")).toEqual([]);
      const row = (await db.runHistory("crawl", 5))[0]!;
      expect([row.scheduled_for, row.attempt, row.status]).toEqual([slot, 0, "running"]);
      expect(row.lease_until!).toBeGreaterThan(Date.now());
    });

    it("durable retry: fail -> reload before retry_at -> the retry runs exactly once after retry_at", async () => {
      const a = await tab("a");
      await a.cron.controller.register({ id: "flaky", schedule: "0 * * * *", command: "false", maxRetries: 1, backoffMs: 5 * MIN });
      await advance(59 * MIN + 1_000); // 01:00 fires and fails (exit 127)
      const slot = at("2026-01-01T01:00:00Z");
      const failed = (await db.runHistory("flaky", 5))[0]!;
      expect([failed.attempt, failed.status]).toEqual([0, "failed"]);
      expect(failed.retry_at! - failed.ended_at!).toBe(5 * MIN); // backoff from when it failed
      reload(a);
      await advance(MIN);
      const b = await tab("b");
      await advance(MIN); // 01:03: not yet due
      expect(b.events("job.fired")).toEqual([]);
      await advance(3 * MIN); // 01:06
      expect(b.events("job.fired").map((e) => e.data)).toEqual([expect.objectContaining({ scheduledFor: slot, attempt: 1, reason: "retry" })]);
      await advance(20 * MIN);
      expect(b.events("job.fired").filter((e) => (e.data as { reason: string }).reason === "retry")).toHaveLength(1);
      expect((await db.runHistory("flaky", 5)).map((r) => [r.attempt, r.status])).toEqual([
        [1, "failed"],
        [0, "failed"],
      ]);
    });

    it("a forward clock jump past the lease never interrupts this tab's live run", async () => {
      const t = await tab("a");
      await t.cron.controller.register({ id: "crawl", schedule: "*/5 * * * *", command: HANG, timeoutMs: MIN });
      await advance(4 * MIN);
      const slot = at("2026-01-01T00:05:00Z");
      expect(fired(t)).toEqual([slot]);
      vi.setSystemTime(Date.now() + 3 * MIN); // wall clock jumps; the run's timeout timer has not fired
      t.cron.wake();
      await advance(0);
      expect(t.events("job.recovered")).toEqual([]);
      expect((await db.runHistory("crawl", 5)).filter((r) => r.scheduled_for === slot).map((r) => [r.attempt, r.status])).toEqual([[0, "running"]]);
      expect(t.events("job.fired").filter((e) => (e.data as { scheduledFor: number }).scheduledFor === slot)).toHaveLength(1);
    });

    it("an exec that throws synchronously settles the claim failed, emits job.settled and retries", async () => {
      let calls = 0;
      const t = await tab("a", {
        exec: (base) =>
          Object.assign(
            ((...args: Parameters<ExecController>) => {
              if (++calls === 1) throw new Error("spawn failed");
              return base(...args);
            }) as unknown as ExecController,
            { get: base.get, list: base.list, observe: base.observe },
          ),
      });
      await t.cron.controller.register({ id: "flight-search", schedule: "*/5 * * * *", command: SEARCH, maxRetries: 1, backoffMs: 1_000 });
      await advance(4 * MIN);
      const slot = at("2026-01-01T00:05:00Z");
      expect(t.events("job.settled").map((e) => e.data)).toEqual([{ scheduledFor: slot, outcome: "failed", exitCode: null }]);
      expect((await db.runHistory("flight-search", 5)).map((r) => [r.attempt, r.status, r.retry_at])).toEqual([[0, "failed", slot + 1_000]]);
      await advance(1_500);
      expect(t.events("job.fired").map((e) => e.data)).toEqual([expect.objectContaining({ scheduledFor: slot, attempt: 1, reason: "retry" })]);
      expect((await db.runHistory("flight-search", 5)).map((r) => [r.attempt, r.status])).toEqual([
        [1, "succeeded"],
        [0, "failed"],
      ]);
    });

    describe("timer ticks after sleep follow catchUp", () => {
      const cases = [
        { policy: false, runs: 0 },
        { policy: true, runs: 1 },
        { policy: { max: 3 }, runs: 3 },
      ] as const;
      for (const { policy, runs } of cases) {
        it(`catchUp ${JSON.stringify(policy)} -> ${runs} run(s) after a 1 h sleep`, async () => {
          const t = await tab("a");
          await t.cron.controller.register({ id: "flight-search", schedule: "*/5 * * * *", command: SEARCH, catchUp: policy });
          vi.setSystemTime(at("2026-01-01T01:02:00Z")); // machine slept: timers did not run
          t.cron.wake();
          await advance(10_000);
          const missed = t.events("job.missed").map((e) => e.data);
          expect(missed).toEqual([{ count: 12, firstAt: at("2026-01-01T00:05:00Z"), lastAt: at("2026-01-01T01:00:00Z"), ran: runs }]);
          expect(fired(t)).toHaveLength(runs);
          expect(t.events("job.fired").every((e) => (e.data as { reason: string }).reason === "catch-up")).toBe(true);
          expect(t.cron.controller.get("flight-search")!.inspect().detail.missed).toBe(12 - runs);
        });
      }

      it("an on-time tick still fires with catchUp false", async () => {
        const t = await tab("a");
        await t.cron.controller.register({ id: "flight-search", schedule: "*/5 * * * *", command: SEARCH, catchUp: false });
        vi.setSystemTime(at("2026-01-01T00:05:20Z")); // 20 s late: throttled, not asleep
        t.cron.wake();
        await advance(0);
        expect(t.events("job.fired").map((e) => e.data)).toEqual([expect.objectContaining({ scheduledFor: at("2026-01-01T00:05:00Z"), reason: "schedule" })]);
        expect(t.events("job.missed")).toEqual([]);
      });
    });
  });
});
