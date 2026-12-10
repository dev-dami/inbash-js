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
  readonly kvDelete: (ns: string, key: string) => boolean;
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

  /** Insert a running run; false if (job_id, scheduled_for, attempt) already exists. */
  readonly runClaim: (claim: RunClaim) => boolean;
  /** Move a running run to a final status; false if it was not running. */
  readonly runSettle: (key: RunKey, outcome: RunOutcome) => boolean;
  /** Running runs whose lease_until < now, oldest first. */
  readonly runsExpired: () => readonly RunRow[];
  /** Newest first. */
  readonly runHistory: (jobId: string, limit: number) => readonly RunRow[];

  /** Insert events with their caller-assigned seq; the batch is atomic. DbError "duplicate" on a seen seq. */
  readonly eventAppend: (events: readonly RuntimeEvent[]) => void;
  /** Ascending seq. */
  readonly eventRange: (query: EventQuery) => readonly RuntimeEvent[];
  /** Delete events with seq <= throughSeq; returns the count. */
  readonly eventPrune: (throughSeq: number) => number;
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
