/**
 * cron: recurring execution with durable state in SQLite (host side).
 *
 *   await runtime.cron.register({ id: "flight-search", schedule: "*\/5 * * * *",
 *                                 command: "node /app/search.js", catchUp: true });
 *
 * There is no crond in the guest. The leader tab's scheduler is the only clock.
 *
 * Durable model (SQLite, opfs-sahpool in the browser, in-memory in Node):
 *   jobs(id PK, schedule, tz, command JSON, catch_up JSON, max_retries, backoff_ms,
 *        timeout_ms, next_run, last_run, status, retries, updated_at)
 *   runs(job_id, scheduled_for, attempt, status, process_id, lease_tab, lease_until,
 *        started_at, ended_at, exit_code, retry_at, PK(job_id, scheduled_for, attempt))
 *   (schema v2 adds jobs.missed, jobs.skipped and runs.retry_at)
 *
 * Reopen (when this tab becomes leader):
 *  1. runs with status=running and lease_until < now (live runs renew their lease every
 *     leaseMs/3) -> interrupted. retries < max_retries -> new attempt due now (reason
 *     "retry"), else failed. Emits job.recovered. Then runsPendingRetry(now): failed or
 *     interrupted runs whose retry_at is due get their next attempt (also on every tick).
 *  2. jobs with status=active and next_run <= now: count fires in [next_run, now].
 *     catchUp false -> skip all; true -> one coalesced run; { max } -> run the last `max`.
 *     Emits job.missed { count, ran }; jobs.missed persists the count. next_run = first fire after now.
 *     Fires due while paused or idle emit job.skipped and add to jobs.skipped.
 *  3. Arm one timer for min(next_run). Re-evaluate on visibilitychange:visible and
 *     machine resume (background timers are throttled; a late fire is a normal fire).
 *  The PK on runs makes a fire idempotent across tabs and reloads.
 */
import type { CommandInput } from "../core/command.ts";
import type { CatchUp, Controller, Listener, Snapshot, Unsubscribe } from "../core/controller.ts";
import type { JobSpec, Trust } from "../core/ops.ts";
import type { ReportOptions } from "./cron/report.ts";

/** Includes JobSpec's `trust`/`grants` (§11: default "agent", an agent run is confined to its `grants` and needs caps.users). */
export type JobInput = Omit<JobSpec, "command"> & { readonly command: CommandInput };

/** The row as persisted. Column names match the spec's jobs table, plus policy columns. */
export interface JobRow {
  readonly id: string;
  readonly schedule: string;
  readonly tz: string | null;
  readonly command: string; // canonical(Command) JSON
  readonly catch_up: string; // JSON of CatchUp
  readonly max_retries: number;
  readonly backoff_ms: number;
  readonly timeout_ms: number;
  /** §11: trust of each fire's process (default "agent"). */
  readonly trust: Trust;
  /** §11: JSON of the fire's Grants, or null for none. */
  readonly grants: string | null;
  readonly next_run: number | null;
  readonly last_run: number | null;
  /** `idle`: registered with `start: false`, never armed. */
  readonly status: "idle" | "active" | "paused" | "cancelled";
  readonly retries: number;
  /** Fires due while closed and not run. Owned by `jobAddCounters`; `jobUpsert` keeps it on update. */
  readonly missed: number;
  /** Fires due while paused or idle. Owned by `jobAddCounters`; `jobUpsert` keeps it on update. */
  readonly skipped: number;
  readonly updated_at: number;
}

export interface RunRow {
  readonly job_id: string;
  readonly scheduled_for: number;
  readonly attempt: number;
  readonly status: "running" | "succeeded" | "failed" | "interrupted" | "skipped";
  readonly process_id: string | null;
  readonly lease_tab: string | null;
  readonly lease_until: number | null;
  readonly started_at: number | null;
  readonly ended_at: number | null;
  readonly exit_code: number | null;
  /** When the retry this failed/interrupted run scheduled is due; null = none set (due at once if attempts remain). */
  readonly retry_at: number | null;
}

export interface Job extends Controller<"job"> {
  /** Fire now, outside the schedule (reason "manual"). Resolves with the run's process id. */
  readonly run: () => Promise<Snapshot<"process">>;
  readonly history: (limit?: number) => Promise<readonly RunRow[]>;
}

export interface CronController {
  /** Upsert by id. Starts armed unless `{ start: false }`. Revives a cancelled job. */
  readonly register: (job: JobInput, options?: { readonly start?: boolean }) => Promise<Job>;
  readonly get: (id: string) => Job | undefined;
  readonly list: () => readonly Job[];
  /** Delete the row and its runs. `cancel` keeps them for audit; this does not. */
  readonly remove: (id: string) => Promise<void>;
  /** Job definitions as data, for a server fallback that must guarantee the schedule. */
  readonly export: () => Promise<readonly JobSpec[]>;
  readonly observe: (listener: Listener<readonly Snapshot<"job">[]>) => Unsubscribe;
  /**
   * Send confirmed runs to `options.url` through the durable outbox (queued offline,
   * flushed when the network is back, deleted only when the server acks them).
   * `null` stops reporting; rows already queued stay for a later `report(options)`.
   */
  readonly report: (options: ReportOptions | null) => void;
}

/** Next fire times after `from` (ms), and how many missed fires a policy runs. Pure. */
export { nextFires, catchUpCount, ScheduleError } from "./cron/schedule.ts";
export { createCron } from "./cron/controller.ts";
export type { CronDeps, CronRuntime } from "./cron/controller.ts";
export type { ReportOptions } from "./cron/report.ts";
