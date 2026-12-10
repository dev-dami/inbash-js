/**
 * The durable layer behind store, cron and the event log. `DbApi` is the
 * synchronous core (one SQLite connection); `Db` is the same surface made
 * async, which is what callers see in both Node (in-memory) and the browser
 * (dedicated worker, opfs-sahpool VFS).
 */
import type { EventType, RuntimeEvent } from "../../core/events.ts";
import type { Json } from "../../core/ops.ts";
import type { JobRow, RunRow } from "../cron.ts";
import type { Entry, SetOptions } from "../storage.ts";

export type KvSetResult =
  | { readonly ok: true; readonly entry: Entry }
  /** `rev` is the current visible rev (0 = absent or expired). */
  | { readonly ok: false; readonly code: "conflict"; readonly rev: number };

/** A row the sweep deleted, so the store can emit `store.written` op "expire". */
export interface KvExpired {
  readonly ns: string;
  readonly key: string;
  readonly rev: number;
}

export interface RunKey {
  readonly job_id: string;
  readonly scheduled_for: number;
  readonly attempt: number;
}

export interface RunClaim extends RunKey {
  readonly lease_tab: string;
  readonly lease_until: number;
  readonly process_id?: string | null;
}

export interface RunOutcome {
  readonly status: Exclude<RunRow["status"], "running">;
  readonly exit_code?: number | null;
}

export interface JobCounters {
  readonly missed?: number;
  readonly skipped?: number;
}

/**
 * One report row as stored and as sent (minus `tries`/`next_try_at`). A `summary` row stands for
 * `count` succeeded runs of `job_id` scheduled in [scheduled_for, last_scheduled_for].
 */
export interface OutboxRow {
  /** `job|scheduled_for|attempt` for a run; content-derived for a summary. The server dedupes on it. */
  readonly key: string;
  readonly kind: "run" | "summary";
  readonly job_id: string;
  readonly scheduled_for: number;
  readonly last_scheduled_for: number | null;
  readonly attempt: number;
  readonly status: Exclude<RunRow["status"], "running">;
  readonly exit_code: number | null;
  readonly started_at: number | null;
  readonly ended_at: number | null;
  readonly duration_ms: number | null;
  readonly count: number;
  readonly created_at: number;
  readonly tries: number;
  readonly next_try_at: number | null;
}

export interface OutboxStats {
  readonly rows: number;
  /** Runs represented (summary rows count `count`). */
  readonly runs: number;
  /** Rows whose status is not `succeeded`. */
  readonly failures: number;
  readonly oldest: number | null;
  /** Earliest deferred `next_try_at`, null when nothing is deferred. */
  readonly nextTryAt: number | null;
}

export interface EventQuery {
  /** Exclusive lower bound on seq. Default 0. */
  readonly after?: number;
  readonly limit: number;
  readonly types?: readonly EventType[];
}

export interface DbApi {
  /** Apply pending migrations; returns the schema version. Idempotent. */
  readonly migrate: () => number;
  readonly schemaVersion: () => number;

  /** Rows with `expires_at <= now` are invisible. */
  readonly kvGet: (ns: string, key: string) => Entry | undefined;
  /** Throws DbError "not-json" for values JSON cannot represent exactly. */
  readonly kvSet: (ns: string, key: string, value: Json, options?: SetOptions) => KvSetResult;
  /** `rev` is the revision of the deleted visible row, 0 when nothing was deleted. */
  readonly kvDelete: (ns: string, key: string) => { readonly deleted: boolean; readonly rev: number };
  readonly kvList: (ns: string, options?: { readonly prefix?: string; readonly limit?: number }) => readonly Entry[];
  readonly kvClear: (ns: string) => number;
  /** Delete expired rows; returns what was deleted. */
  readonly kvSweep: () => readonly KvExpired[];

  /** Upsert by id. `command` must be JSON text; it is stored canonicalised. */
  readonly jobUpsert: (row: JobRow) => void;
  readonly jobGet: (id: string) => JobRow | undefined;
  readonly jobList: () => readonly JobRow[];
  /** Deletes the job and all its runs. */
  readonly jobDelete: (id: string) => boolean;
  /** Adds to the job's missed/skipped counters (non-negative integers). False if no such job. */
  readonly jobAddCounters: (id: string, counters: JobCounters) => boolean;

  /** Insert a running run; false if (job_id, scheduled_for, attempt) already exists. */
  readonly runClaim: (claim: RunClaim) => boolean;
  /**
   * Move a running run to a final status; false if it was not running.
   * `retryAt` (ms) records when the retry this settle schedules is due.
   */
  readonly runSettle: (key: RunKey, outcome: RunOutcome, retryAt?: number | null) => boolean;
  /** Heartbeat: set lease_until only if the run is running and `leaseTab` holds the lease. */
  readonly runRenewLease: (key: RunKey, leaseTab: string, leaseUntil: number) => boolean;
  /** Record the process of a running run; false if it is not running. */
  readonly runSetProcess: (key: RunKey, processId: string) => boolean;
  /**
   * Durable retry queue: failed/interrupted runs of `active` jobs with `attempt < jobs.max_retries`
   * (or `interrupted` with null `process_id`: claimed but never started, so it used no attempt;
   * hard-capped at `attempt < max_retries + 3` and its 24 h window is anchored to `scheduled_for`),
   * no later attempt row for the same fire, that ended (else started) within the last 24 h of
   * the db clock (the cutoff uses the db clock; the due check uses the caller's `now`), and `retry_at` not null and <= `now`.
   * Contract: callers must pass `retryAt` on every settle that wants a retry; a null
   * `retry_at` is never due on a `failed` row. Exception: an `interrupted` run with null
   * `retry_at` is due at once (still within the 24 h bound).
   * Ordered by due time.
   */
  readonly runsPendingRetry: (now: number) => readonly RunRow[];
  /** Running runs whose lease_until < now, oldest first. */
  readonly runsExpired: () => readonly RunRow[];
  /** Newest first. */
  readonly runHistory: (jobId: string, limit: number) => readonly RunRow[];

  /**
   * `runSettle` plus, when it settled (the run was running), one outbox row for the run,
   * in the same transaction. Same arguments and result as `runSettle`; with `maxQueue`, an append
   * that leaves more than `maxQueue` rows runs `outboxCompact(maxQueue)` in that transaction.
   */
  readonly outboxAppendInSettle: (key: RunKey, outcome: RunOutcome, retryAt?: number | null, maxQueue?: number) => boolean;
  /**
   * Rows due at `now` (next_try_at null or <= now), oldest first, at most `limit`, and while
   * their JSON fits `maxBytes` (always at least one row, so a batch makes progress).
   */
  readonly outboxBatch: (limit: number, maxBytes: number, now: number) => readonly OutboxRow[];
  /** Delete these keys (the server acked them); returns the count deleted. */
  readonly outboxAck: (keys: readonly string[]) => number;
  /** A failed send: tries + 1 and next_try_at = `nextTryAt` for these keys. */
  readonly outboxDefer: (keys: readonly string[], nextTryAt: number) => number;
  /**
   * Above `maxQueue` rows: merge every succeeded run and summary row into one summary per job.
   * Above 2 x maxQueue after that: delete the oldest rows down to 2 x maxQueue.
   */
  readonly outboxCompact: (maxQueue: number) => { readonly compacted: number; readonly dropped: number };
  readonly outboxStats: () => OutboxStats;

  /** Insert events with their caller-assigned seq; the batch is atomic. DbError "duplicate" on a seen seq. */
  readonly eventAppend: (events: readonly RuntimeEvent[]) => void;
  /** Ascending seq. */
  readonly eventRange: (query: EventQuery) => readonly RuntimeEvent[];
  /** Delete events with seq <= throughSeq; returns the count. */
  readonly eventPrune: (throughSeq: number) => number;
  /** The highest persisted seq, 0 when the table is empty. A new session continues above it. */
  readonly eventMaxSeq: () => number;
}

export type DbMethod = keyof DbApi;

export type Db = {
  readonly [K in DbMethod]: (...args: Parameters<DbApi[K]>) => Promise<ReturnType<DbApi[K]>>;
} & { readonly close: () => Promise<void> };

export type DbErrorCode = "not-json" | "closed" | "invalid" | "duplicate" | "bad-request" | "sqlite";

export class DbError extends Error {
  readonly code: DbErrorCode;
  constructor(code: DbErrorCode, message: string) {
    super(message);
    this.name = "DbError";
    this.code = code;
  }
}
