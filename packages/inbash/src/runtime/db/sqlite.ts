/**
 * The synchronous core: one SQLite connection (sqlite-wasm oo1), prepared
 * statements cached per SQL text, transactions where atomicity matters.
 * Used in-process in Node (in-memory) and inside the browser db worker
 * (opfs-sahpool for "persistent", in-memory for "memory").
 */
import type { BindingSpec, Database, PreparedStatement, Sqlite3Static, SqlValue } from "@sqlite.org/sqlite-wasm";
import type { EventType, RuntimeEvent } from "../../core/events.ts";
import type { Json } from "../../core/ops.ts";
import type { JobRow, RunRow } from "../cron.ts";
import type { Entry, SetOptions } from "../storage.ts";
import { opaqueImport } from "../../kernel/opaque-import.ts";
import { canonicalJsonText, toJsonText } from "./json.ts";
import { META_DDL, MIGRATIONS, SCHEMA_VERSION } from "./schema.ts";
import {
  DbError,
  type Db,
  type DbApi,
  type DbMethod,
  type EventQuery,
  type JobCounters,
  type KvExpired,
  type KvSetResult,
  type OutboxRow,
  type OutboxStats,
  type RunClaim,
  type RunKey,
  type RunOutcome,
} from "./types.ts";

type Row = Record<string, SqlValue>;
export type Clock = () => number;

/** Every DbApi method, checked complete by the compiler. */
const METHOD_SET: { readonly [K in DbMethod]: true } = {
  migrate: true,
  schemaVersion: true,
  kvGet: true,
  kvSet: true,
  kvDelete: true,
  kvList: true,
  kvClear: true,
  kvSweep: true,
  jobUpsert: true,
  jobGet: true,
  jobList: true,
  jobDelete: true,
  jobAddCounters: true,
  runClaim: true,
  runSettle: true,
  runRenewLease: true,
  runSetProcess: true,
  runsPendingRetry: true,
  runsExpired: true,
  runHistory: true,
  outboxAppendInSettle: true,
  outboxBatch: true,
  outboxAck: true,
  outboxDefer: true,
  outboxCompact: true,
  outboxStats: true,
  eventAppend: true,
  eventRange: true,
  eventPrune: true,
  eventMaxSeq: true,
};
export const DB_METHODS: readonly DbMethod[] = Object.keys(METHOD_SET) as DbMethod[];
export function isDbMethod(name: string): name is DbMethod {
  return Object.hasOwn(METHOD_SET, name);
}

function num(row: Row, col: string): number {
  const v = row[col];
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  throw new DbError("sqlite", `column ${col}: expected integer`);
}
function numOrNull(row: Row, col: string): number | null {
  return row[col] === null ? null : num(row, col);
}
function str(row: Row, col: string): string {
  const v = row[col];
  if (typeof v === "string") return v;
  throw new DbError("sqlite", `column ${col}: expected text`);
}
function strOrNull(row: Row, col: string): string | null {
  return row[col] === null ? null : str(row, col);
}

function toEntry(row: Row): Entry {
  return {
    key: str(row, "key"),
    value: JSON.parse(str(row, "value")) as Json,
    rev: num(row, "rev"),
    updatedAt: num(row, "updated_at"),
    expiresAt: numOrNull(row, "expires_at"),
  };
}

function toJob(row: Row): JobRow {
  return {
    id: str(row, "id"),
    schedule: str(row, "schedule"),
    tz: strOrNull(row, "tz"),
    command: str(row, "command"),
    catch_up: str(row, "catch_up"),
    max_retries: num(row, "max_retries"),
    backoff_ms: num(row, "backoff_ms"),
    timeout_ms: num(row, "timeout_ms"),
    trust: str(row, "trust") as JobRow["trust"],
    grants: strOrNull(row, "grants"),
    next_run: numOrNull(row, "next_run"),
    last_run: numOrNull(row, "last_run"),
    status: str(row, "status") as JobRow["status"],
    retries: num(row, "retries"),
    missed: num(row, "missed"),
    skipped: num(row, "skipped"),
    updated_at: num(row, "updated_at"),
  };
}

function toRun(row: Row): RunRow {
  return {
    job_id: str(row, "job_id"),
    scheduled_for: num(row, "scheduled_for"),
    attempt: num(row, "attempt"),
    status: str(row, "status") as RunRow["status"],
    process_id: strOrNull(row, "process_id"),
    lease_tab: strOrNull(row, "lease_tab"),
    lease_until: numOrNull(row, "lease_until"),
    started_at: numOrNull(row, "started_at"),
    ended_at: numOrNull(row, "ended_at"),
    exit_code: numOrNull(row, "exit_code"),
    retry_at: numOrNull(row, "retry_at"),
  };
}

function toEvent(row: Row): RuntimeEvent {
  return {
    seq: num(row, "seq"),
    at: num(row, "at"),
    source: str(row, "source"),
    type: str(row, "type"),
    data: JSON.parse(str(row, "data")) as Json,
  } as RuntimeEvent;
}

function isInt(n: number, min: number): boolean {
  return Number.isSafeInteger(n) && n >= min;
}

const JOB_COLS =
  "id, schedule, command, next_run, last_run, status, retries, tz, catch_up, max_retries, backoff_ms, timeout_ms, missed, skipped, updated_at, trust, grants";
const RUN_COLS = "job_id, scheduled_for, attempt, status, process_id, lease_tab, lease_until, started_at, ended_at, exit_code, retry_at";
const OUTBOX_COLS =
  "key, kind, job_id, scheduled_for, last_scheduled_for, attempt, status, exit_code, started_at, ended_at, duration_ms, count, created_at, tries, next_try_at";
const utf8 = new TextEncoder();

function toOutbox(row: Row): OutboxRow {
  return {
    key: str(row, "key"),
    kind: str(row, "kind") as OutboxRow["kind"],
    job_id: str(row, "job_id"),
    scheduled_for: num(row, "scheduled_for"),
    last_scheduled_for: numOrNull(row, "last_scheduled_for"),
    attempt: num(row, "attempt"),
    status: str(row, "status") as OutboxRow["status"],
    exit_code: numOrNull(row, "exit_code"),
    started_at: numOrNull(row, "started_at"),
    ended_at: numOrNull(row, "ended_at"),
    duration_ms: numOrNull(row, "duration_ms"),
    count: num(row, "count"),
    created_at: num(row, "created_at"),
    tries: num(row, "tries"),
    next_try_at: numOrNull(row, "next_try_at"),
  };
}

export class SqliteDb implements DbApi {
  readonly #db: Database;
  readonly #now: Clock;
  readonly #stmts = new Map<string, PreparedStatement>();

  constructor(db: Database, now: Clock) {
    this.#db = db;
    this.#now = now;
    db.exec(META_DDL);
  }

  #stmt(sql: string): PreparedStatement {
    let stmt = this.#stmts.get(sql);
    if (!stmt) {
      stmt = this.#db.prepare(sql);
      this.#stmts.set(sql, stmt);
    }
    return stmt;
  }

  #all(sql: string, bind?: BindingSpec): Row[] {
    const stmt = this.#stmt(sql);
    try {
      if (bind) stmt.bind(bind);
      const rows: Row[] = [];
      while (stmt.step()) rows.push(stmt.get({}));
      return rows;
    } finally {
      stmt.reset(true);
    }
  }

  #one(sql: string, bind?: BindingSpec): Row | undefined {
    return this.#all(sql, bind)[0];
  }

  /** Runs a statement; returns the number of rows changed. */
  #run(sql: string, bind?: BindingSpec): number {
    this.#all(sql, bind);
    return this.#db.changes();
  }

  #tx<T>(fn: () => T): T {
    return this.#db.transaction("IMMEDIATE", fn);
  }

  migrate(): number {
    return this.#tx(() => {
      const from = this.schemaVersion();
      if (from > SCHEMA_VERSION) throw new DbError("invalid", `schema ${from} is newer than ${SCHEMA_VERSION}`);
      for (let v = from; v < SCHEMA_VERSION; v++) {
        const sql = MIGRATIONS[v];
        if (sql === undefined) throw new DbError("invalid", `missing migration ${v} -> ${v + 1}`);
        this.#db.exec(sql);
      }
      if (from !== SCHEMA_VERSION) {
        this.#run("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [
          String(SCHEMA_VERSION),
        ]);
      }
      return SCHEMA_VERSION;
    });
  }

  schemaVersion(): number {
    const row = this.#one("SELECT value FROM meta WHERE key = 'schema_version'");
    return row ? Number(str(row, "value")) : 0;
  }

  kvGet(ns: string, key: string): Entry | undefined {
    const row = this.#one(
      "SELECT key, value, rev, updated_at, expires_at FROM kv WHERE ns = ? AND key = ? AND (expires_at IS NULL OR expires_at > ?)",
      [ns, key, this.#now()],
    );
    return row && toEntry(row);
  }

  kvSet(ns: string, key: string, value: Json, options: SetOptions = {}): KvSetResult {
    const text = toJsonText(value);
    const { ttl, ifRev } = options;
    // Reject (not clamp) anything that would round to an expiry of 0 ms or less.
    if (ttl !== undefined && !(Number.isFinite(ttl) && ttl >= 0.001)) throw new DbError("invalid", "ttl must be at least 0.001 seconds");
    if (ifRev !== undefined && !isInt(ifRev, 0)) throw new DbError("invalid", "ifRev must be a non-negative integer");
    return this.#tx(() => {
      const now = this.#now();
      const row = this.#one("SELECT rev, expires_at FROM kv WHERE ns = ? AND key = ?", [ns, key]);
      const rawRev = row ? num(row, "rev") : 0;
      const expiresAtNow = row ? numOrNull(row, "expires_at") : null;
      const visibleRev = row && (expiresAtNow === null || expiresAtNow > now) ? rawRev : 0;
      if (ifRev !== undefined && ifRev !== visibleRev) return { ok: false, code: "conflict", rev: visibleRev };
      const entry: Entry = {
        key,
        value,
        rev: rawRev + 1,
        updatedAt: now,
        expiresAt: ttl === undefined ? null : now + Math.round(ttl * 1000),
      };
      this.#run(
        `INSERT INTO kv (ns, key, value, expires_at, rev, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (ns, key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at,
           rev = excluded.rev, updated_at = excluded.updated_at`,
        [ns, key, text, entry.expiresAt, entry.rev, now],
      );
      return { ok: true, entry: { ...entry, value: JSON.parse(text) as Json } };
    });
  }

  /** Deletes a visible row. Expired rows are left for `kvSweep` to report. */
  kvDelete(ns: string, key: string): { deleted: boolean; rev: number } {
    const row = this.#all("DELETE FROM kv WHERE ns = ? AND key = ? AND (expires_at IS NULL OR expires_at > ?) RETURNING rev", [ns, key, this.#now()])[0];
    return row === undefined ? { deleted: false, rev: 0 } : { deleted: true, rev: num(row, "rev") };
  }

  kvList(ns: string, options: { readonly prefix?: string; readonly limit?: number } = {}): readonly Entry[] {
    const prefix = options.prefix ?? "";
    if (options.limit !== undefined && !isInt(options.limit, 1)) throw new DbError("invalid", "limit must be a positive integer");
    return this.#all(
      `SELECT key, value, rev, updated_at, expires_at FROM kv
       WHERE ns = ?1 AND substr(key, 1, length(?2)) = ?2 AND (expires_at IS NULL OR expires_at > ?3)
       ORDER BY key LIMIT ?4`,
      [ns, prefix, this.#now(), options.limit ?? -1],
    ).map(toEntry);
  }

  /** Deletes the visible rows of `ns` and counts them. Expired rows are left for `kvSweep`. */
  kvClear(ns: string): number {
    return this.#run("DELETE FROM kv WHERE ns = ? AND (expires_at IS NULL OR expires_at > ?)", [ns, this.#now()]);
  }

  kvSweep(): readonly KvExpired[] {
    return this.#all("DELETE FROM kv WHERE expires_at <= ? RETURNING ns, key, rev", [this.#now()]).map((row) => ({
      ns: str(row, "ns"),
      key: str(row, "key"),
      rev: num(row, "rev"),
    }));
  }

  /** Inserts or updates a job. On update `last_run` (owned by `runClaim`) and the counters (owned by `jobAddCounters`) are kept. */
  jobUpsert(row: JobRow): void {
    const command = canonicalJsonText(row.command);
    const catchUp = canonicalJsonText(row.catch_up);
    this.#run(
      `INSERT INTO jobs (${JOB_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET schedule = excluded.schedule, command = excluded.command,
         next_run = excluded.next_run, status = excluded.status,
         retries = excluded.retries, tz = excluded.tz, catch_up = excluded.catch_up,
         max_retries = excluded.max_retries, backoff_ms = excluded.backoff_ms,
         timeout_ms = excluded.timeout_ms, updated_at = excluded.updated_at,
         trust = excluded.trust, grants = excluded.grants`,
      [
        row.id,
        row.schedule,
        command,
        row.next_run,
        row.last_run,
        row.status,
        row.retries,
        row.tz,
        catchUp,
        row.max_retries,
        row.backoff_ms,
        row.timeout_ms,
        row.missed,
        row.skipped,
        row.updated_at,
        row.trust,
        row.grants,
      ],
    );
  }

  jobGet(id: string): JobRow | undefined {
    const row = this.#one(`SELECT ${JOB_COLS} FROM jobs WHERE id = ?`, [id]);
    return row && toJob(row);
  }

  jobList(): readonly JobRow[] {
    return this.#all(`SELECT ${JOB_COLS} FROM jobs ORDER BY id`).map(toJob);
  }

  jobDelete(id: string): boolean {
    return this.#tx(() => {
      this.#run("DELETE FROM runs WHERE job_id = ?", [id]);
      return this.#run("DELETE FROM jobs WHERE id = ?", [id]) > 0;
    });
  }

  jobAddCounters(id: string, counters: JobCounters): boolean {
    const missed = counters.missed ?? 0;
    const skipped = counters.skipped ?? 0;
    if (!isInt(missed, 0) || !isInt(skipped, 0)) throw new DbError("invalid", "counters must be non-negative integers");
    return (
      this.#run("UPDATE jobs SET missed = missed + ?, skipped = skipped + ?, updated_at = ? WHERE id = ?", [missed, skipped, this.#now(), id]) > 0
    );
  }

  /**
   * Claims one run by inserting its (job_id, scheduled_for, attempt) row; a
   * duplicate key loses and changes nothing. This only rejects a duplicate key
   * on one connection. Real cross-tab exclusion comes from the opfs-sahpool
   * exclusive lock plus the leader Web Lock, not from this function.
   */
  runClaim(claim: RunClaim): boolean {
    return this.#tx(() => {
      const now = this.#now();
      const inserted = this.#run(
        `INSERT INTO runs (job_id, scheduled_for, attempt, status, process_id, lease_tab, lease_until, started_at)
         VALUES (?, ?, ?, 'running', ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        [claim.job_id, claim.scheduled_for, claim.attempt, claim.process_id ?? null, claim.lease_tab, claim.lease_until, now],
      );
      if (inserted === 0) return false;
      this.#run("UPDATE jobs SET last_run = max(coalesce(last_run, ?1), ?1), updated_at = ?2 WHERE id = ?3", [
        claim.scheduled_for,
        now,
        claim.job_id,
      ]);
      return true;
    });
  }

  runSettle(key: RunKey, outcome: RunOutcome, retryAt: number | null = null): boolean {
    if (retryAt !== null && !isInt(retryAt, 0)) throw new DbError("invalid", "retryAt must be a non-negative integer");
    return (
      this.#run(
        `UPDATE runs SET status = ?, exit_code = ?, ended_at = ?, lease_until = NULL, retry_at = ?
         WHERE job_id = ? AND scheduled_for = ? AND attempt = ? AND status = 'running'`,
        [outcome.status, outcome.exit_code ?? null, this.#now(), retryAt, key.job_id, key.scheduled_for, key.attempt],
      ) > 0
    );
  }

  runRenewLease(key: RunKey, leaseTab: string, leaseUntil: number): boolean {
    if (!isInt(leaseUntil, 0)) throw new DbError("invalid", "leaseUntil must be a non-negative integer");
    return (
      this.#run(
        `UPDATE runs SET lease_until = ?
         WHERE job_id = ? AND scheduled_for = ? AND attempt = ? AND status = 'running' AND lease_tab = ?`,
        [leaseUntil, key.job_id, key.scheduled_for, key.attempt, leaseTab],
      ) > 0
    );
  }

  runSetProcess(key: RunKey, processId: string): boolean {
    return (
      this.#run(
        `UPDATE runs SET process_id = ?
         WHERE job_id = ? AND scheduled_for = ? AND attempt = ? AND status = 'running'`,
        [processId, key.job_id, key.scheduled_for, key.attempt],
      ) > 0
    );
  }

  runsPendingRetry(now: number): readonly RunRow[] {
    const cols = RUN_COLS.split(", ").map((c) => `r.${c}`).join(", ");
    return this.#all(
      `SELECT ${cols} FROM runs r JOIN jobs j ON j.id = r.job_id
       WHERE r.status IN ('failed', 'interrupted') AND j.status = 'active'
         AND (
           (r.attempt < j.max_retries AND coalesce(r.ended_at, r.started_at) >= ?2 - 86400000)
           OR (r.status = 'interrupted' AND r.process_id IS NULL AND r.attempt < j.max_retries + 3 AND r.scheduled_for >= ?2 - 86400000)
         )
         AND (r.retry_at <= ?1 OR (r.retry_at IS NULL AND r.status = 'interrupted'))
         AND NOT EXISTS (SELECT 1 FROM runs l WHERE l.job_id = r.job_id AND l.scheduled_for = r.scheduled_for AND l.attempt > r.attempt)
       ORDER BY coalesce(r.retry_at, r.ended_at, 0), r.job_id, r.scheduled_for, r.attempt`,
      [now, this.#now()],
    ).map(toRun);
  }

  runsExpired(): readonly RunRow[] {
    return this.#all(
      `SELECT ${RUN_COLS} FROM runs WHERE status = 'running' AND lease_until < ? ORDER BY lease_until, job_id, scheduled_for, attempt`,
      [this.#now()],
    ).map(toRun);
  }

  runHistory(jobId: string, limit: number): readonly RunRow[] {
    return this.#all(`SELECT ${RUN_COLS} FROM runs WHERE job_id = ? ORDER BY scheduled_for DESC, attempt DESC LIMIT ?`, [
      jobId,
      limit,
    ]).map(toRun);
  }

  outboxAppendInSettle(key: RunKey, outcome: RunOutcome, retryAt: number | null = null, maxQueue?: number): boolean {
    return this.#tx(() => {
      if (!this.runSettle(key, outcome, retryAt)) return false;
      const run = this.#one("SELECT started_at, ended_at FROM runs WHERE job_id = ? AND scheduled_for = ? AND attempt = ?", [
        key.job_id,
        key.scheduled_for,
        key.attempt,
      ]);
      const started = run ? numOrNull(run, "started_at") : null;
      const ended = run ? numOrNull(run, "ended_at") : null;
      // OR REPLACE: a fire re-run after jobDelete + register reuses its key; the newer outcome wins.
      this.#run(
        `INSERT OR REPLACE INTO outbox (key, kind, job_id, scheduled_for, attempt, status, exit_code, started_at, ended_at, duration_ms, count, created_at)
         VALUES (?, 'run', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        [
          `${key.job_id}|${key.scheduled_for}|${key.attempt}`,
          key.job_id,
          key.scheduled_for,
          key.attempt,
          outcome.status,
          outcome.exit_code ?? null,
          started,
          ended,
          started !== null && ended !== null ? Math.max(0, ended - started) : null,
          this.#now(),
        ],
      );
      // Bound the queue on append, in the same transaction, so a long backoff cannot grow it without limit.
      if (maxQueue !== undefined && num(this.#one("SELECT count(*) AS n FROM outbox") ?? { n: 0 }, "n") > maxQueue) this.#compact(maxQueue);
      return true;
    });
  }

  outboxBatch(limit: number, maxBytes: number, now: number): readonly OutboxRow[] {
    if (!isInt(limit, 1) || !isInt(maxBytes, 1)) throw new DbError("invalid", "limit and maxBytes must be positive integers");
    const rows = this.#all(`SELECT ${OUTBOX_COLS} FROM outbox WHERE next_try_at IS NULL OR next_try_at <= ? ORDER BY created_at, key LIMIT ?`, [
      now,
      limit,
    ]).map(toOutbox);
    const out: OutboxRow[] = [];
    let bytes = 0;
    for (const row of rows) {
      const { tries: _t, next_try_at: _n, ...wire } = row;
      bytes += utf8.encode(JSON.stringify(wire)).length;
      if (out.length > 0 && bytes > maxBytes) break;
      out.push(row);
    }
    return out;
  }

  outboxAck(keys: readonly string[]): number {
    if (keys.length === 0) return 0;
    return this.#run("DELETE FROM outbox WHERE key IN (SELECT value FROM json_each(?))", [JSON.stringify(keys)]);
  }

  outboxDefer(keys: readonly string[], nextTryAt: number): number {
    if (!isInt(nextTryAt, 0)) throw new DbError("invalid", "nextTryAt must be a non-negative integer");
    if (keys.length === 0) return 0;
    return this.#run("UPDATE outbox SET tries = tries + 1, next_try_at = ? WHERE key IN (SELECT value FROM json_each(?))", [
      nextTryAt,
      JSON.stringify(keys),
    ]);
  }

  outboxCompact(maxQueue: number): { readonly compacted: number; readonly dropped: number } {
    if (!isInt(maxQueue, 1)) throw new DbError("invalid", "maxQueue must be a positive integer");
    return this.#tx(() => this.#compact(maxQueue));
  }

  /** Compaction body; the caller holds the transaction. */
  #compact(maxQueue: number): { readonly compacted: number; readonly dropped: number } {
    const total = (): number => num(this.#one("SELECT count(*) AS n FROM outbox") ?? { n: 0 }, "n");
    {
      if (total() <= maxQueue) return { compacted: 0, dropped: 0 };
      let compacted = 0;
      const groups = this.#all(
        `SELECT job_id, count(*) AS rows_n, sum(count) AS runs_n, min(scheduled_for) AS first,
                max(coalesce(last_scheduled_for, scheduled_for)) AS last, min(created_at) AS created
         FROM outbox WHERE status = 'succeeded' GROUP BY job_id HAVING count(*) > 1`,
      );
      for (const g of groups) {
        const jobId = str(g, "job_id");
        const [first, last, runs] = [num(g, "first"), num(g, "last"), num(g, "runs_n")];
        this.#run("DELETE FROM outbox WHERE job_id = ? AND status = 'succeeded'", [jobId]);
        // The key is derived from the content, so a resend of the same summary dedupes on the server.
        this.#run(
          `INSERT OR REPLACE INTO outbox (key, kind, job_id, scheduled_for, last_scheduled_for, attempt, status, count, created_at)
           VALUES (?, 'summary', ?, ?, ?, 0, 'succeeded', ?, ?)`,
          [`summary|${jobId}|${first}|${last}|${runs}`, jobId, first, last, runs, num(g, "created")],
        );
        compacted += num(g, "rows_n") - 1;
      }
      const over = total() - 2 * maxQueue;
      const dropped = over > 0 ? this.#run("DELETE FROM outbox WHERE key IN (SELECT key FROM outbox ORDER BY created_at, key LIMIT ?)", [over]) : 0;
      return { compacted, dropped };
    }
  }

  outboxStats(): OutboxStats {
    const row = this.#one(
      `SELECT count(*) AS rows_n, coalesce(sum(count), 0) AS runs_n, coalesce(sum(status != 'succeeded'), 0) AS failures,
              min(created_at) AS oldest, min(next_try_at) AS next_try FROM outbox`,
    ) ?? { rows_n: 0, runs_n: 0, failures: 0, oldest: null, next_try: null };
    return {
      rows: num(row, "rows_n"),
      runs: num(row, "runs_n"),
      failures: num(row, "failures"),
      oldest: numOrNull(row, "oldest"),
      nextTryAt: numOrNull(row, "next_try"),
    };
  }

  eventAppend(events: readonly RuntimeEvent[]): void {
    const rows = events.map((e) => [e.seq, e.at, e.source, e.type, toJsonText(e.data)] as const);
    this.#tx(() => {
      for (const row of rows) {
        if (this.#one("SELECT 1 AS hit FROM events WHERE seq = ?", [row[0]])) throw new DbError("duplicate", `event seq ${row[0]} exists`);
        this.#run("INSERT INTO events (seq, at, source, type, data) VALUES (?, ?, ?, ?, ?)", [...row]);
      }
    });
  }

  eventRange(query: EventQuery): readonly RuntimeEvent[] {
    const types: readonly EventType[] | undefined = query.types;
    return this.#all(
      `SELECT seq, at, source, type, data FROM events
       WHERE seq > ?1 AND (?2 IS NULL OR type IN (SELECT value FROM json_each(?2)))
       ORDER BY seq LIMIT ?3`,
      [query.after ?? 0, types ? JSON.stringify(types) : null, query.limit],
    ).map(toEvent);
  }

  eventPrune(throughSeq: number): number {
    return this.#run("DELETE FROM events WHERE seq <= ?", [throughSeq]);
  }

  eventMaxSeq(): number {
    return Number(this.#one("SELECT COALESCE(MAX(seq), 0) AS seq FROM events")?.["seq"] ?? 0);
  }

  close(): void {
    for (const stmt of this.#stmts.values()) stmt.finalize();
    this.#stmts.clear();
    this.#db.close();
  }
}

let module: Promise<Sqlite3Static> | undefined;
/**
 * Node only: the sqlite-wasm module, initialised once per realm. Reached through
 * `opaqueImport` so app bundlers never follow it; in browsers sqlite-wasm lives
 * only inside the pre-bundled `db.worker.js` (see worker.ts).
 */
export function loadSqlite(): Promise<Sqlite3Static> {
  module ??= (opaqueImport("@sqlite.org/sqlite-wasm") as Promise<{ default: () => Promise<Sqlite3Static> }>).then((mod) => mod.default());
  return module;
}

/** Wrap an opened connection and bring its schema up to date. */
export function openCore(db: Database, now: Clock): SqliteDb {
  const core = new SqliteDb(db, now);
  core.migrate();
  return core;
}

export function openMemoryCore(sqlite3: Sqlite3Static, now: Clock): SqliteDb {
  return openCore(new sqlite3.oo1.DB(":memory:", "c"), now);
}

/** The async `Db` over an in-process core. Calls after `close` reject "closed". */
export function toAsyncDb(core: SqliteDb): Db {
  let closed = false;
  const methods: Partial<Record<DbMethod, (...args: readonly unknown[]) => Promise<unknown>>> = {};
  for (const method of DB_METHODS) {
    const fn = core[method] as (...args: readonly unknown[]) => unknown;
    methods[method] = async (...args) => {
      if (closed) throw new DbError("closed", "database is closed");
      return Reflect.apply(fn, core, args);
    };
  }
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    core.close();
  };
  return { ...methods, close } as unknown as Db;
}

/** Node (and tests): same SQL, in-memory, no worker. Browsers use `openWorkerDb({ memory: true })`. */
export async function createMemoryDb(options: { readonly now?: Clock } = {}): Promise<Db> {
  return toAsyncDb(openMemoryCore(await loadSqlite(), options.now ?? Date.now));
}
