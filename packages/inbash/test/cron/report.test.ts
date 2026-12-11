/**
 * cron.report: the durable outbox reporter against the real reference server
 * (`@dev-dami/inbash/server` createRunsHandler) over Web Request/Response. The transport is
 * a ReportNet that can go offline or lose a response after the server stored it.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { toCommand } from "../../src/core/command.ts";
import type { PendingEvent } from "../../src/core/state.ts";
import type { RequestSpec } from "../../src/core/ops.ts";
import { createReporter } from "../../src/runtime/cron/report.ts";
import type { OnlineTarget, ReportNet, ReportOptions, Reporter } from "../../src/runtime/cron/report.ts";
import { createMemoryDb } from "../../src/runtime/db/index.ts";
import type { Db } from "../../src/runtime/db/index.ts";
import { loadSqlite } from "../../src/runtime/db/sqlite.ts";
import type { JobRow } from "../../src/runtime/cron.ts";
import type { NetResponse } from "../../src/runtime/network.ts";
import { createMemoryRunsStore, createRunsHandler } from "../../src/server/index.ts";
import type { ReportedRun } from "../../src/server/index.ts";
import { createTestGuest } from "../../src/testing/index.ts";
import { createTab } from "./helpers.ts";
import type { Tab } from "./helpers.ts";

const URL_ = "https://api.example.test/runs";
const MIN = 60_000;
const SEARCH = "node /app/search.js";

type Handler = (request: Request) => Promise<Response>;

interface Link {
  online: boolean;
  /** The server handles the request, then the response is lost. */
  loseAck: boolean;
  /** Rewrites the acked list of a 200 (a partial ack). */
  ackFilter: ((keys: string[]) => string[]) | null;
  readonly sent: RequestSpec[];
}

const sentRuns = (spec: RequestSpec): ReportedRun[] => (JSON.parse(spec.body!) as { runs: ReportedRun[] }).runs;

function link(): Link {
  return { online: true, loseAck: false, ackFilter: null, sent: [] };
}

function serverNet(handler: Handler, l: Link, onSend?: () => void): ReportNet {
  return {
    fetch: async (spec) => {
      if (!l.online) throw new Error("offline");
      l.sent.push(spec);
      onSend?.();
      const res = await handler(new Request(spec.url, { method: spec.method ?? "GET", headers: spec.headers as [string, string][], body: spec.body ?? null }));
      let body = await res.text();
      if (l.loseAck) throw new Error("connection reset");
      if (l.ackFilter && res.status === 200) {
        const parsed = JSON.parse(body) as { acked: string[] };
        body = JSON.stringify({ ...parsed, acked: l.ackFilter(parsed.acked) });
      }
      const response: NetResponse = {
        url: spec.url,
        status: res.status,
        headers: [...res.headers.entries()],
        body,
        cache: "bypass",
        ok: res.ok,
        json: <T>() => JSON.parse(body) as T,
        text: () => body,
        bytes: () => new TextEncoder().encode(body),
      };
      return response;
    },
  };
}

const bearer = (request: Request): string | null => request.headers.get("authorization")?.replace(/^Bearer /, "") ?? null;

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
    updated_at: Date.now(),
  };
}

let slot = 0;
/** Settle `n` runs of `jobId` through the outbox (as cron does with reporting on). */
async function seed(db: Db, jobId: string, n: number, status: "succeeded" | "failed" = "succeeded"): Promise<string[]> {
  if (!(await db.jobGet(jobId))) await db.jobUpsert(job(jobId));
  const keys: string[] = [];
  for (let i = 0; i < n; i++) {
    const key = { job_id: jobId, scheduled_for: ++slot * MIN, attempt: 0 };
    await db.runClaim({ ...key, lease_tab: "t", lease_until: Date.now() + 30_000 });
    await db.outboxAppendInSettle(key, { status, exit_code: status === "succeeded" ? 0 : 1 });
    keys.push(`${jobId}|${key.scheduled_for}|0`);
  }
  return keys;
}

/** Let timers due now fire and real I/O (Request/Response streams) settle until `check` holds. */
async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await vi.advanceTimersByTimeAsync(1);
    await new Promise((r) => setImmediate(r));
  }
  throw new Error("until: condition never held");
}

interface Rig {
  readonly db: Db;
  readonly link: Link;
  readonly reporter: Reporter;
  readonly events: PendingEvent[];
  readonly errors: unknown[];
  readonly target: EventTarget;
}

const reporters: Reporter[] = [];
const dbs: Db[] = [];
let store: ReturnType<typeof createMemoryRunsStore>;
let handler: Handler;

async function rig(options: Partial<ReportOptions> = {}, more: { readonly handler?: Handler; readonly db?: Db; readonly user?: string; readonly random?: () => number } = {}): Promise<Rig> {
  const db = more.db ?? (await createMemoryDb({ now: Date.now }));
  if (!more.db) dbs.push(db);
  const l = link();
  const events: PendingEvent[] = [];
  const errors: unknown[] = [];
  const target = new EventTarget();
  const reporter = createReporter({
    db,
    net: serverNet(more.handler ?? handler, l),
    now: Date.now,
    random: more.random ?? (() => 0.5),
    emit: (e) => events.push(...e),
    onError: (e) => errors.push(e),
    target: target as unknown as OnlineTarget,
  });
  reporter.configure({ url: URL_, jitterMs: 0, minIntervalMs: 0, headers: { authorization: `Bearer ${more.user ?? "u1"}` }, ...options });
  reporter.start();
  reporters.push(reporter);
  return { db, link: l, reporter, events, errors, target };
}

const ofType = (events: PendingEvent[], type: PendingEvent["type"]): PendingEvent["data"][] => events.filter((e) => e.type === type).map((e) => e.data);

beforeAll(async () => {
  await loadSqlite();
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(Date.parse("2026-01-01T00:00:00Z"));
  store = createMemoryRunsStore();
  handler = createRunsHandler({ authenticate: bearer, store, burst: 1_000, now: Date.now });
});

afterEach(async () => {
  for (const r of reporters.splice(0)) r.stop();
  for (const db of dbs.splice(0)) await db.close();
  vi.useRealTimers();
});

describe("cron.report reporter", () => {
  it("offline: rows persist through failed sends; `online` flushes them and the acks clear the outbox", async () => {
    const r = await rig();
    r.link.online = false;
    const keys = await seed(r.db, "a", 3);
    await r.reporter.flush();
    expect((await r.db.outboxStats()).rows).toBe(3);
    expect(ofType(r.events, "job.report-failed")[0]).toMatchObject({ status: 0 });
    // A network failure is not persisted as a deadline: a reload retries at once.
    expect((await r.db.outboxStats()).nextTryAt).toBeNull();
    await vi.advanceTimersByTimeAsync(10 * MIN); // backoff retries while offline: nothing lost
    expect((await r.db.outboxStats()).rows).toBe(3);
    expect(store.runs()).toHaveLength(0);

    r.link.online = true;
    r.target.dispatchEvent(new Event("online"));
    await until(async () => (await r.db.outboxStats()).rows === 0);
    expect(store.runs().map((x) => x.key).sort()).toEqual([...keys].sort());
    expect(store.runs()[0]).toMatchObject({ user: "u1", kind: "run", job_id: "a", status: "succeeded", exit_code: 0, received_at: expect.any(Number) });
    expect(ofType(r.events, "job.reported")).toEqual([{ count: 3 }]);
    expect(r.errors).toEqual([]);
  });

  it("partial ack: only acked keys are deleted; the rest is resent after a backoff", async () => {
    const r = await rig();
    const [k1, k2, k3] = await seed(r.db, "a", 3);
    r.link.ackFilter = (acked) => acked.filter((k) => k !== k3);
    await r.reporter.flush();
    const left = await r.db.outboxBatch(10, 65_536, Number.MAX_SAFE_INTEGER);
    expect(left.map((x) => x.key)).toEqual([k3]);
    expect(left[0]!.tries).toBe(1); // the 2xx that acked nothing backed off and deferred the row
    expect(ofType(r.events, "job.reported")).toEqual([{ count: 2 }]);
    expect(sentRuns(r.link.sent[0]!).map((x) => x.key)).toEqual([k1, k2, k3]);

    r.link.ackFilter = null;
    await vi.advanceTimersByTimeAsync(5_000);
    await until(async () => (await r.db.outboxStats()).rows === 0);
    expect(sentRuns(r.link.sent.at(-1)!).map((x) => x.key)).toEqual([k3]);
    expect(store.runs()).toHaveLength(3);
  });

  it("lost ack: the server stored the batch, the client resends the same keys, the server dedupes", async () => {
    const r = await rig();
    const keys = await seed(r.db, "a", 2);
    r.link.loseAck = true;
    await r.reporter.flush();
    expect(store.runs()).toHaveLength(2);
    expect((await r.db.outboxStats()).rows).toBe(2);
    expect(ofType(r.events, "job.report-failed")[0]).toMatchObject({ status: 0 });

    r.link.loseAck = false;
    r.target.dispatchEvent(new Event("online"));
    await until(async () => (await r.db.outboxStats()).rows === 0);
    expect(r.link.sent.map((s) => sentRuns(s).map((x) => x.key))).toEqual([keys, keys]);
    expect(store.runs()).toHaveLength(2);
  });

  it("429: Retry-After is honoured and persisted, so neither this tab nor a reload sends early", async () => {
    const limited = createRunsHandler({ authenticate: bearer, store, burst: 1, refillMs: 20_000, now: Date.now });
    const r = await rig({}, { handler: limited });
    await seed(r.db, "a", 1);
    await r.reporter.flush();
    expect(store.runs()).toHaveLength(1);

    await seed(r.db, "a", 1);
    await r.reporter.flush();
    const t = Date.now();
    expect(ofType(r.events, "job.report-failed")).toEqual([{ status: 429, retryAt: t + 20_000 }]);
    expect(await r.db.outboxStats()).toMatchObject({ rows: 1, nextTryAt: t + 20_000 });

    await r.reporter.flush(); // the bucket says no: nothing is sent
    const reload = await rig({}, { handler: limited, db: r.db });
    await reload.reporter.flush();
    expect(r.link.sent).toHaveLength(2);
    expect(reload.link.sent).toHaveLength(0);
    reload.reporter.stop();

    await vi.advanceTimersByTimeAsync(19_000);
    expect(r.link.sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_000);
    await until(async () => (await r.db.outboxStats()).rows === 0);
    expect(r.link.sent).toHaveLength(3);
    expect(store.runs()).toHaveLength(2);
  });

  it("200 reporters coming online at once spread their first sends over jitterMs", async () => {
    const t0 = Date.now();
    const at: number[] = [];
    let seedRng = 1;
    const mulberry = (a: number) => (): number => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (let i = 0; i < 200; i++) {
      const db = await createMemoryDb({ now: Date.now });
      dbs.push(db);
      await seed(db, "a", 1);
      const l = link();
      const reporter = createReporter({
        db,
        net: serverNet(handler, l, () => at.push(Date.now() - t0)),
        now: Date.now,
        random: mulberry(seedRng++),
        emit: () => {},
        onError: (e) => {
          throw e;
        },
        target: undefined,
      });
      reporter.configure({ url: URL_, jitterMs: 30_000, headers: { authorization: `Bearer u${i}` } });
      reporters.push(reporter);
    }
    for (const r of reporters) r.start();
    expect(at).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(30_000);
    await until(() => store.runs().length === 200);
    expect(at).toHaveLength(200);
    expect(Math.max(...at)).toBeLessThan(30_000);
    expect(Math.max(...at) - Math.min(...at)).toBeGreaterThan(25_000);
    const perSecond = new Map<number, number>();
    for (const ms of at) perSecond.set(Math.floor(ms / 1000), (perSecond.get(Math.floor(ms / 1000)) ?? 0) + 1);
    expect(Math.max(...perSecond.values())).toBeLessThanOrEqual(20); // ~6.7 expected per second
  }, 30_000);

  it("queue cap: above maxQueue succeeded runs fold into a summary, failures are sent one by one", async () => {
    const r = await rig({ maxQueue: 5 });
    await seed(r.db, "a", 8);
    const failed = await seed(r.db, "a", 3, "failed");
    await r.reporter.flush();
    const runs = r.link.sent.flatMap(sentRuns);
    expect(runs.filter((x) => x.status === "failed").map((x) => x.key)).toEqual(failed);
    const summaries = runs.filter((x) => x.kind === "summary");
    expect(summaries.reduce((n, x) => n + x.count, 0)).toBe(8);
    expect(summaries.every((x) => x.status === "succeeded" && x.last_scheduled_for! > x.scheduled_for)).toBe(true);
    expect(ofType(r.events, "job.report-dropped")).toEqual([]);
    expect((await r.db.outboxStats()).rows).toBe(0);
  });

  it("queue cap: failures are dropped only past 2 x maxQueue, oldest first, with job.report-dropped", async () => {
    const r = await rig({ maxQueue: 5 });
    r.link.online = false;
    const failed = await seed(r.db, "a", 12, "failed");
    await r.reporter.flush();
    expect(ofType(r.events, "job.report-dropped")).toEqual([{ count: 2 }]);
    r.link.online = true;
    r.target.dispatchEvent(new Event("online"));
    await until(async () => (await r.db.outboxStats()).rows === 0);
    expect(r.link.sent.flatMap(sentRuns).map((x) => x.key)).toEqual(failed.slice(2));
  });
});

describe("cron.report non-retryable 4xx", () => {
  const status = (code: number, inner?: Handler): Handler => async (req) => (inner && code === 0 ? inner(req) : new Response("{}", { status: code }));

  it("413: halves the batch and retries promptly once; a second 413 backs off at the cap", async () => {
    let calls = 0;
    const big: Handler = async (req) => {
      const n = ((await req.clone().json()) as { runs: unknown[] }).runs.length;
      calls++;
      return n > 2 ? new Response("{}", { status: 413 }) : handler(req);
    };
    const r = await rig({ batchSize: 8 }, { handler: big });
    await seed(r.db, "a", 8);
    await r.reporter.flush();
    await until(() => r.link.sent.length >= 2);
    expect(r.link.sent.map((s) => sentRuns(s).length).slice(0, 2)).toEqual([8, 4]);
    expect(ofType(r.events, "job.report-failed")[0]).toMatchObject({ status: 413 });
    // 8 -> 4 promptly (no backoff); the 4 is still too big (413 again): backs off, no fast loop.
    const before = r.link.sent.length;
    expect(before).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.link.sent.length).toBe(before);
    expect(calls).toBe(before);
    expect((await r.db.outboxStats()).rows).toBe(8);
  });

  it("401/403: rows kept, job.report-failed carries the status, the timer is disarmed until report(options) or online", async () => {
    for (const code of [401, 403]) {
      const r = await rig({}, { handler: status(code) });
      await seed(r.db, "a", 2);
      await r.reporter.flush();
      expect(ofType(r.events, "job.report-failed")).toEqual([{ status: code, retryAt: null }]);
      await vi.advanceTimersByTimeAsync(2 * 60 * MIN);
      expect(r.link.sent).toHaveLength(1);
      await r.reporter.flush();
      expect(r.link.sent).toHaveLength(1);
      expect((await r.db.outboxStats()).rows).toBe(2);
      r.reporter.configure({ url: URL_, jitterMs: 0, minIntervalMs: 0 });
      await vi.advanceTimersByTimeAsync(1);
      await until(() => r.link.sent.length === 2);
      await vi.advanceTimersByTimeAsync(2 * 60 * MIN);
      expect(r.link.sent).toHaveLength(2); // refused again: halted again
      r.target.dispatchEvent(new Event("online"));
      await until(() => r.link.sent.length === 3);
    }
  });

  it("400/422: rows kept, event emitted, backs off at the cap (no fast retry)", async () => {
    for (const code of [400, 422]) {
      const r = await rig({}, { handler: status(code) });
      await seed(r.db, "a", 1);
      await r.reporter.flush();
      const t = Date.now();
      expect(ofType(r.events, "job.report-failed")).toEqual([{ status: code, retryAt: t + 15 * MIN }]);
      await vi.advanceTimersByTimeAsync(14 * MIN);
      expect(r.link.sent).toHaveLength(1);
      expect((await r.db.outboxStats()).rows).toBe(1);
      await vi.advanceTimersByTimeAsync(MIN + 1);
      await until(() => r.link.sent.length === 2);
    }
  });

  it("settle storm during a long backoff keeps the outbox <= 2 x maxQueue, failures preserved", async () => {
    const r = await rig({ maxQueue: 5 }, { handler: status(400) });
    await seed(r.db, "a", 1, "failed");
    await r.reporter.flush(); // backs off 15 min
    const failed: string[] = [];
    for (let i = 0; i < 40; i++) {
      const key = { job_id: "a", scheduled_for: ++slot * MIN, attempt: 0 };
      await r.db.runClaim({ ...key, lease_tab: "t", lease_until: Date.now() + 30_000 });
      const failing = i % 10 === 0;
      await r.db.outboxAppendInSettle(key, { status: failing ? "failed" : "succeeded", exit_code: failing ? 1 : 0 }, null, 5);
      if (failing) failed.push(`a|${key.scheduled_for}|0`);
      expect((await r.db.outboxStats()).rows).toBeLessThanOrEqual(10);
    }
    expect((await r.db.outboxStats()).failures).toBe(failed.length + 1);
  });
});

describe("cron.report through the cron runtime", () => {
  let tab: Tab;
  let shared: Db;

  afterEach(async () => {
    tab.cron.close();
    await shared.close();
  });

  it("a settle writes its outbox row in the same transaction and kicks a send; report(null) stops both", async () => {
    shared = await createMemoryDb({ now: Date.now });
    const l = link();
    const guest = createTestGuest();
    guest.script(toCommand(SEARCH), { stdout: "ok\n", durationMs: 100 });
    tab = createTab(shared, "a", guest, { cron: { net: serverNet(handler, l), random: () => 0.5, onlineTarget: new EventTarget() as unknown as OnlineTarget } });
    await tab.cron.open();
    tab.cron.controller.report({ url: URL_, jitterMs: 0, minIntervalMs: 0, headers: { authorization: "Bearer u1" } });
    const job = await tab.cron.controller.register({ id: "search", schedule: "*/5 * * * *", command: SEARCH }, { start: false });

    await job.run();
    await vi.advanceTimersByTimeAsync(200);
    await until(() => store.runs().length === 1);
    expect(store.runs()[0]).toMatchObject({ job_id: "search", status: "succeeded", exit_code: 0, attempt: 0 });
    await until(async () => (await shared.outboxStats()).rows === 0);
    expect(tab.events("job.reported")).toMatchObject([{ source: "machine:main", data: { count: 1 } }]);

    tab.cron.controller.report(null);
    await job.run();
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await job.history()).filter((x) => x.status === "succeeded")).toHaveLength(2);
    expect((await shared.outboxStats()).rows).toBe(0);
    expect(l.sent).toHaveLength(1);
    expect(store.runs()).toHaveLength(1);
  });

  it("rejects bad options synchronously", async () => {
    shared = await createMemoryDb({ now: Date.now });
    tab = createTab(shared, "a", createTestGuest());
    expect(() => tab.cron.controller.report({ url: "" })).toThrow(TypeError);
    expect(() => tab.cron.controller.report({ url: URL_, batchSize: 0 })).toThrow(/batchSize/);
  });
});
