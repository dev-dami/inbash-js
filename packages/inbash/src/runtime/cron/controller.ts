/**
 * The cron runtime: one Job controller (kind "job") per registered job, and
 * one scheduler per tab that owns the only clock (a single timer). See the
 * header of ../cron.ts for the durable model and the reopen steps.
 *
 * Public calls are sugar over dispatch: `register` -> Op cron.register,
 * `job.run()` -> Op cron.run, `job.start/pause/resume/cancel` -> Op control.
 * The runtime wires `handlers` and `control` into its OpHandlers; the handlers
 * call the controllers' own verbs (ControllerMachine), which commit through
 * RuntimeState. Every fire (scheduled or manual) dispatches an `exec` Op with
 * `parent: job id`, so the run is a child of the job (cancel cascades); the
 * process id is written to the run row and `job.fired` records it.
 *
 * Leases: a live run's lease is renewed every leaseMs/3 (heartbeat); a run whose
 * tab died expires after leaseMs and the next leader recovers it. Retries are
 * durable: a failed run is settled with `retry_at`, and `runsPendingRetry` on open
 * and on every tick re-enqueues the ones that are due. No in-memory backoff timers.
 */
import { toCommand } from "../../core/command.ts";
import type { Command } from "../../core/command.ts";
import { ControllerError, isTerminal } from "../../core/controller.ts";
import type { Caps, CatchUp, ControllerId, JobDetail, Snapshot, Verb } from "../../core/controller.ts";
import { ControllerMachine } from "../../core/machine.ts";
import { DEFAULT_TRUST, envelope, isGrants } from "../../core/ops.ts";
import type { Dispatch, Grants, JobSpec, Op, OpEnvelope, OpHandlers, Origin } from "../../core/ops.ts";
import { defaultOnError } from "../../core/events.ts";
import type { EventMap } from "../../core/events.ts";
import type { PendingEvent, StateWriter } from "../../core/state.ts";
import type { Db, RunKey, RunOutcome } from "../db/types.ts";
import type { ExecController, ExecResult, Process } from "../process.ts";
import type { CronController, Job, JobInput, JobRow, RunRow } from "../cron.ts";
import { catchUpCount, firesIn, parseSchedule } from "./schedule.ts";
import type { Schedule } from "./schedule.ts";
import { createReporter } from "./report.ts";
import type { OnlineTarget, ReportNet, ReportOptions } from "./report.ts";

export interface CronDeps {
  readonly state: StateWriter;
  readonly db: Db;
  /** Looks up the Process an `exec` Op created (its `.get`). The real one is runtime.exec. */
  readonly exec: Pick<ExecController, "get">;
  /** This tab; written as `runs.lease_tab`. */
  readonly tabId: string;
  /** The runtime's dispatch; public calls go through it. */
  readonly dispatch: Dispatch;
  /** Origin stamped on public calls. Default "local". */
  readonly origin?: Origin;
  readonly now?: () => number;
  /** A run's lease; the live run renews it every leaseMs/3. Default 30_000. */
  readonly leaseMs?: number;
  /** Where background write errors go (counters, lease renewals). Default `reportError`, else `console.error`. */
  readonly onError?: (error: unknown) => void;
  /** Transport for `cron.report` (the runtime's net gateway, so its policy applies). Without it sends fail as offline. */
  readonly net?: ReportNet;
  /** Controller the `job.report*` events are committed on. Default "machine:main"; silent when it is not registered. */
  readonly source?: ControllerId;
  /** [0, 1) for report jitter. Default Math.random. */
  readonly random?: () => number;
  /** Fires `online` (a reporter flush trigger). Default `globalThis` when it has addEventListener (a window or worker). */
  readonly onlineTarget?: OnlineTarget;
}

export interface CronRuntime {
  /** `runtime.cron`. */
  readonly controller: CronController;
  /** Op handlers for the runtime's dispatch. */
  readonly handlers: Pick<OpHandlers, "cron.register" | "cron.run">;
  /** The control-op handler for `job:*` targets. */
  readonly control: (op: Extract<Op, { readonly op: "control" }>) => Promise<ControllerId>;
  /**
   * Become the scheduler (leader): load jobs, recover expired runs, catch up, arm the timer.
   * `restored`: the machine came back from a snapshot (REAP done), so every run still
   * `running` under another tab's lease lost its process: recover it now, not at lease expiry.
   */
  readonly open: (options?: { readonly restored?: boolean }) => Promise<void>;
  /** Re-evaluate the timer now (visibility change, machine resume). */
  readonly wake: () => void;
  /** Stop scheduling (leader lost, tab unloading). Rows stay as they are. */
  readonly close: () => void;
  /** @internal Flush the report outbox now (respecting the token bucket and backoff). */
  readonly flushReport: () => Promise<void>;
}

/** Spec fields compared on re-register; a difference emits job.updated. */
const SPEC_FIELDS = ["schedule", "tz", "command", "catchUp", "maxRetries", "backoffMs", "timeoutMs", "trust", "grants"] as const;
/** Newest runs per job checked for orphans after a restore (a job has at most one live run per fire). */
const ORPHAN_SCAN = 20;
const JOB_CAPS: Caps<"job"> = { start: "arm", pause: "disarm", resume: "rearm", cancel: "retire" };
const DEFAULTS = { catchUp: false as CatchUp, maxRetries: 2, backoffMs: 30_000, timeoutMs: 600_000 };
/** Skipped fires recorded as `runs` rows (and `job.skipped` events) per resume; the counter stays exact. */
const SKIPPED_ROWS = 50;
const MAX_DELAY = 2 ** 31 - 1;
/** A timer tick is "on time" when the latest due slot is at most this late (or one period, if shorter). */
const LATE_MS = 60_000;

interface Fire {
  readonly scheduledFor: number;
  readonly attempt: number;
  readonly reason: "schedule" | "catch-up" | "retry" | "manual";
  readonly started?: { readonly resolve: (id: ControllerId<"process">) => void; readonly reject: (error: unknown) => void };
}

interface Scheduler {
  readonly deps: CronDeps;
  readonly now: () => number;
  readonly closed: () => boolean;
  readonly arm: () => void;
  readonly leaseMs: number;
  /** A durable retry is due at `at`: wake the timer for it. */
  readonly retryAt: (at: number) => void;
  readonly onError: (error: unknown) => void;
  /** Settle a run row; with reporting on, also append its outbox row in the same transaction. */
  readonly settle: (key: RunKey, outcome: RunOutcome, retryAt?: number | null) => Promise<boolean>;
}

type Key = { readonly job_id: string; readonly scheduled_for: number; readonly attempt: number };

function rowFromSpec(spec: JobSpec, prev: JobRow | undefined, now: number): JobRow {
  return {
    id: spec.id,
    schedule: spec.schedule,
    tz: spec.tz ?? null,
    command: JSON.stringify(spec.command),
    catch_up: JSON.stringify(spec.catchUp ?? DEFAULTS.catchUp),
    max_retries: spec.maxRetries ?? DEFAULTS.maxRetries,
    backoff_ms: spec.backoffMs ?? DEFAULTS.backoffMs,
    timeout_ms: spec.timeoutMs ?? DEFAULTS.timeoutMs,
    trust: spec.trust ?? DEFAULT_TRUST,
    grants: spec.grants === undefined ? null : JSON.stringify(spec.grants),
    next_run: prev?.next_run ?? null,
    last_run: prev?.last_run ?? null,
    status: prev?.status ?? "idle",
    retries: prev?.retries ?? 0,
    missed: prev?.missed ?? 0,
    skipped: prev?.skipped ?? 0,
    updated_at: now,
  };
}

function specFromRow(row: JobRow): JobSpec {
  return {
    id: row.id,
    schedule: row.schedule,
    command: JSON.parse(row.command) as Command,
    ...(row.tz === null ? {} : { tz: row.tz }),
    catchUp: JSON.parse(row.catch_up) as CatchUp,
    maxRetries: row.max_retries,
    backoffMs: row.backoff_ms,
    timeoutMs: row.timeout_ms,
    trust: row.trust,
    ...(row.grants === null ? {} : { grants: JSON.parse(row.grants) as Grants }),
  };
}

class JobMachine extends ControllerMachine<"job"> {
  row: JobRow;
  schedule: Schedule;
  /** While true, verb effects only move in-memory state (restoring rows from the db). */
  silent = false;
  readonly #cron: Scheduler;
  readonly #queue: Fire[] = [];
  #busy = false;
  #activeRun: ControllerId<"process"> | null = null;
  /** The run row this job's live process holds, so recovery never interrupts it. */
  #activeKey: { readonly scheduled_for: number; readonly attempt: number } | null = null;
  #heartbeat: ReturnType<typeof setInterval> | null = null;
  /** True from the moment cancel starts (before its cascade settles the live run). */
  #retiring = false;

  constructor(cron: Scheduler, row: JobRow, controllerId: ControllerId<"job">) {
    const schedule = parseSchedule(row.schedule, row.tz);
    super(cron.deps.state, {
      id: controllerId,
      kind: "job",
      caps: JOB_CAPS,
      label: row.id,
      command: JSON.parse(row.command) as Command,
      detail: JobMachine.detailOf(row, null),
    });
    this.#cron = cron;
    this.row = row;
    this.schedule = schedule;
    // cancel cascades to the live run before the job retires; mark it first so that run is not retried.
    const cancel = this.cancel;
    (this as { cancel: typeof cancel }).cancel = ((reason?: string) => {
      this.#retiring = true;
      return cancel(reason).finally(() => {
        this.#retiring = isTerminal(this.inspect().status);
      });
    }) as typeof cancel;
  }

  static detailOf(row: JobRow, activeRun: ControllerId<"process"> | null): JobDetail {
    return {
      schedule: row.schedule,
      nextRun: row.next_run,
      lastRun: row.last_run,
      retries: row.retries,
      catchUp: JSON.parse(row.catch_up) as CatchUp,
      activeRun,
      missed: row.missed,
      skipped: row.skipped,
    };
  }

  get active(): boolean {
    return this.row.status === "active";
  }

  #detail(): JobDetail {
    return JobMachine.detailOf(this.row, this.#activeRun);
  }

  /** Commit the current detail with the events that explain the change. */
  sync(events: readonly PendingEvent[]): void {
    this.update({ detail: this.#detail(), command: JSON.parse(this.row.command) as Command }, events);
  }

  /**
   * Persist missed/skipped increments (the db owns the counters) and mirror them in the row.
   * A failed counter write never stops scheduling: it goes to `onError`.
   */
  async count(counters: { readonly missed?: number; readonly skipped?: number }): Promise<void> {
    const missed = counters.missed ?? 0;
    const skipped = counters.skipped ?? 0;
    if (missed === 0 && skipped === 0) return;
    this.row = { ...this.row, missed: this.row.missed + missed, skipped: this.row.skipped + skipped };
    try {
      await this.#cron.deps.db.jobAddCounters(this.row.id, { missed, skipped });
    } catch (error) {
      this.#cron.onError(error);
    }
  }

  async persist(patch: Partial<JobRow>): Promise<void> {
    this.row = { ...this.row, ...patch, updated_at: this.#cron.now() };
    if (patch.schedule !== undefined || patch.tz !== undefined) this.schedule = parseSchedule(this.row.schedule, this.row.tz);
    if (!this.silent) await this.#cron.deps.db.jobUpsert(this.row);
  }

  protected async effect(verb: Verb): Promise<void> {
    const now = this.#cron.now();
    if (this.silent) {
      // Restoring: the row already says what is true; keep next_run for catch-up.
    } else if (verb === "start") {
      if (this.row.status === "idle") await this.#skipWhilePaused(now);
      await this.persist({ status: "active", next_run: this.schedule.next(now) });
    } else if (verb === "pause") {
      this.#drop();
      await this.#dropRetries(now);
      await this.persist({ status: "paused" });
    } else if (verb === "resume") {
      await this.#skipWhilePaused(now);
      await this.persist({ status: "active", next_run: this.schedule.next(now) });
    } else {
      this.#drop();
      await this.persist({ status: "cancelled" });
    }
    this.#cron.arm();
  }

  /** Fires that came due while paused or idle: recorded `skipped` (row + job.skipped), never caught up. */
  async #skipWhilePaused(now: number): Promise<void> {
    const from = this.row.next_run;
    if (from === null || from > now) return;
    const { count, last } = firesIn(this.schedule, from, now, SKIPPED_ROWS);
    if (count === 0) return;
    const { db, tabId } = this.#cron.deps;
    const events: PendingEvent[] = [];
    for (const at of last) {
      const key = { job_id: this.row.id, scheduled_for: at, attempt: 0 };
      if (await db.runClaim({ ...key, lease_tab: tabId, lease_until: now })) await this.#cron.settle(key, { status: "skipped" });
      events.push({ type: "job.skipped", data: { job: this.row.id, scheduledFor: at } });
    }
    await this.count({ skipped: count });
    this.row = { ...this.row, next_run: this.schedule.next(now) };
    this.sync(events);
  }

  /**
   * Pausing drops every pending durable retry of this job: the next attempt is
   * claimed and settled `skipped`, so neither resume nor a reload revives it.
   */
  async #dropRetries(now: number): Promise<void> {
    const { db, tabId } = this.#cron.deps;
    for (const run of await db.runsPendingRetry(Number.MAX_SAFE_INTEGER)) {
      if (run.job_id !== this.row.id) continue;
      const key = { job_id: run.job_id, scheduled_for: run.scheduled_for, attempt: run.attempt + 1 };
      if (await db.runClaim({ ...key, lease_tab: tabId, lease_until: now })) await this.#cron.settle(key, { status: "skipped" });
    }
  }

  #drop(): void {
    for (const fire of this.#queue.splice(0)) {
      fire.started?.reject(new ControllerError("cancelled", this.id, `${this.id} stopped before the run started`));
    }
  }

  close(): void {
    this.#drop();
  }

  /** True when `retry` of this fire is already queued or running here. */
  #holds(scheduledFor: number, attempt: number): boolean {
    if (this.#activeKey?.scheduled_for === scheduledFor && this.#activeKey.attempt === attempt) return true;
    return this.#queue.some((f) => f.scheduledFor === scheduledFor && f.attempt === attempt);
  }

  /** A durable retry row came due: enqueue its next attempt once. */
  retry(run: RunRow): void {
    if (!this.active || this.#holds(run.scheduled_for, run.attempt + 1)) return;
    this.enqueue({ scheduledFor: run.scheduled_for, attempt: run.attempt + 1, reason: "retry" });
  }

  /** Reopen step 2: count missed fires and enqueue them per catchUp (`false` runs none). */
  catchUp(now: number): Promise<void> {
    return this.#due(now, false);
  }

  /**
   * A timer tick. The latest due slot is a normal "schedule" fire when it is on time
   * (at most min(LATE_MS, one period) late). A tick after sleep, throttling or a stalled
   * timer is late, and then the same catchUp policy as reopen decides: `false` skips every
   * missed slot including the latest, `true` runs the latest, `{max}` runs the last max.
   */
  tick(now: number): Promise<void> {
    return this.#due(now, true);
  }

  async #due(now: number, timer: boolean): Promise<void> {
    const from = this.row.next_run;
    if (!this.active || from === null || from > now) return;
    const policy = JSON.parse(this.row.catch_up) as CatchUp;
    const keep = Math.max(1, catchUpCount(policy, Number.MAX_SAFE_INTEGER));
    const { count, first, last } = firesIn(this.schedule, from, now, keep);
    await this.persist({ next_run: this.schedule.next(now) });
    if (count === 0 || first === null) return;
    const latest = last[last.length - 1]!;
    const after = this.schedule.next(latest);
    const onTime = timer && now - latest <= Math.min(LATE_MS, after === null ? LATE_MS : after - latest);
    const ran = Math.max(catchUpCount(policy, count), onTime ? 1 : 0);
    const runs = ran === 0 ? [] : last.slice(Math.max(0, last.length - ran));
    await this.count({ missed: count - runs.length });
    if (!onTime || count > 1) this.sync([{ type: "job.missed", data: { count, firstAt: first, lastAt: latest, ran: runs.length } }]);
    for (const at of runs) this.enqueue({ scheduledFor: at, attempt: 0, reason: onTime && at === latest ? "schedule" : "catch-up" });
  }

  /** True when `run` is the row this job's live process holds. */
  owns(run: RunRow): boolean {
    return this.#activeKey !== null && this.#activeKey.scheduled_for === run.scheduled_for && this.#activeKey.attempt === run.attempt;
  }

  /** Recovery (reopen step 1) for one expired run of this job. */
  async recover(run: RunRow): Promise<void> {
    const retry = this.active && run.attempt < this.row.max_retries;
    const key = { job_id: run.job_id, scheduled_for: run.scheduled_for, attempt: run.attempt };
    if (!(await this.#cron.settle(key, { status: retry ? "interrupted" : "failed" }, retry ? this.#cron.now() : null))) return;
    if (retry) await this.persist({ retries: this.row.retries + 1 });
    this.sync([{ type: "job.recovered", data: { scheduledFor: run.scheduled_for, outcome: retry ? "retry" : "failed" } }]);
    if (retry) this.enqueue({ scheduledFor: run.scheduled_for, attempt: run.attempt + 1, reason: "retry" }, true);
  }

  enqueue(fire: Fire, front = false): void {
    if (fire.reason === "schedule" && this.#queue.some((f) => f.reason === "schedule")) {
      // One scheduled fire waits behind a long run; later ones are missed, not stacked.
      void this.count({ missed: 1 })
        .then(() => this.sync([{ type: "job.missed", data: { count: 1, firstAt: fire.scheduledFor, lastAt: fire.scheduledFor, ran: 0 } }]))
        .catch(this.#cron.onError);
      return;
    }
    if (front) this.#queue.unshift(fire);
    else this.#queue.push(fire);
    void this.#pump();
  }

  async #pump(): Promise<void> {
    if (this.#busy || this.#cron.closed()) return;
    const fire = this.#queue.shift();
    if (fire === undefined) return;
    if (fire.reason !== "manual" && !this.active) return this.#pump();
    this.#busy = true;
    const { db, tabId, dispatch, exec } = this.#cron.deps;
    const origin = this.#cron.deps.origin ?? "local";
    const leaseMs = this.#cron.leaseMs;
    const key: Key = { job_id: this.row.id, scheduled_for: fire.scheduledFor, attempt: fire.attempt };
    let claimed = false;
    let proc: Process;
    try {
      // The PK (job_id, scheduled_for, attempt) makes this idempotent across tabs and reloads.
      claimed = await db.runClaim({ ...key, lease_tab: tabId, lease_until: this.#cron.now() + leaseMs });
      if (!claimed) {
        this.#busy = false;
        fire.started?.reject(new ControllerError("invalid-transition", this.id, `run ${fire.scheduledFor}#${fire.attempt} of ${this.id} was already claimed`));
        return this.#pump();
      }
      if (this.#cron.closed()) {
        // Leadership went while claiming: never leave a running row nobody will run.
        // Interrupted, no process_id, retry_at now: the next leader's runsPendingRetry
        // retries it even past maxRetries (it never ran, so it used no attempt).
        this.#busy = false;
        fire.started?.reject(new ControllerError("cancelled", this.id, `scheduler closed before run ${fire.scheduledFor}#${fire.attempt} of ${this.id} started`));
        await this.#cron.settle(key, { status: "interrupted" }, this.#cron.now());
        return;
      }
      this.#beat(key);
      const op: Op = {
        op: "exec",
        spec: {
          command: JSON.parse(this.row.command) as Command,
          parent: this.id,
          timeoutMs: this.row.timeout_ms,
          reject: false,
          label: `job ${this.row.id}`,
          trust: this.row.trust,
          ...(this.row.grants === null ? {} : { grants: JSON.parse(this.row.grants) as Grants }),
        },
      };
      const { target } = await dispatch(envelope(op, origin, this.#cron.now()));
      const made = target === null ? undefined : exec.get(target as ControllerId<"process">);
      if (!made) throw new ControllerError("not-found", this.id, `exec for ${this.id} returned no process`);
      proc = made;
    } catch (error) {
      this.#stopBeat();
      fire.started?.reject(error);
      try {
        // exec failed after the claim: the run failed before it started.
        if (claimed && !this.#cron.closed()) await this.#finish(fire, key, false, null);
        else if (claimed) await this.#cron.settle(key, { status: "failed" });
      } finally {
        this.#busy = false;
        void this.#pump();
      }
      return;
    }
    this.#activeRun = proc.id;
    this.#activeKey = { scheduled_for: fire.scheduledFor, attempt: fire.attempt };
    void Promise.resolve(db.runSetProcess(key, proc.id)).catch(() => {});
    this.row = { ...this.row, last_run: Math.max(this.row.last_run ?? fire.scheduledFor, fire.scheduledFor) };
    this.sync([{ type: "job.fired", data: { scheduledFor: fire.scheduledFor, run: proc.id, attempt: fire.attempt, reason: fire.reason } }]);
    fire.started?.resolve(proc.id);
    proc.then(
      // A db that is gone (tab closing) rejects the settle: report it, never leave it unhandled.
      (result) => void this.#settle(fire, proc, result).catch(this.#cron.onError),
      () => void this.#settle(fire, proc, null).catch(this.#cron.onError),
    );
  }

  /** Heartbeat: renew the live run's lease every leaseMs/3 until it settles. */
  #beat(key: Key): void {
    this.#stopBeat();
    const { db, tabId } = this.#cron.deps;
    const leaseMs = this.#cron.leaseMs;
    const beat = setInterval(() => {
      void Promise.resolve(db.runRenewLease(key, tabId, this.#cron.now() + leaseMs)).then((renewed) => {
        if (renewed || this.#heartbeat !== beat) return;
        // The row is no longer ours (recovered or settled elsewhere): another tab may run this fire.
        this.#stopBeat();
        this.sync([{ type: "job.lease-lost", data: { job: this.row.id, run: this.#activeRun } }]);
      }, this.#cron.onError);
    }, Math.max(1, Math.floor(leaseMs / 3)));
    this.#heartbeat = beat;
  }

  #stopBeat(): void {
    if (this.#heartbeat !== null) clearInterval(this.#heartbeat);
    this.#heartbeat = null;
  }

  /**
   * Always persists the outcome, even after close: a run that finishes after
   * leadership loss is settled, so the next leader never re-runs it. Events,
   * retries and the queue belong to the leader and are skipped once closed.
   */
  async #settle(fire: Fire, proc: Process, result: ExecResult | null): Promise<void> {
    this.#stopBeat();
    const key: Key = { job_id: this.row.id, scheduled_for: fire.scheduledFor, attempt: fire.attempt };
    const exitCode = result?.exitCode ?? null;
    const cancelled = this.#retiring || proc.inspect().status === "cancelled";
    const ok = exitCode === 0 && proc.inspect().status !== "cancelled";
    const closed = this.#cron.closed();
    try {
      if (closed) {
        await this.#cron.settle(key, { status: ok ? "succeeded" : "failed", exit_code: exitCode }, ok || cancelled ? null : this.#retryAt(fire));
        this.#activeRun = null;
        this.#activeKey = null;
      } else await this.#finish(fire, key, ok, exitCode, cancelled);
    } finally {
      this.#busy = false;
      if (!closed) void this.#pump();
    }
  }

  /** When the retry of a failed `fire` is due (exponential backoff), or null when none is left. */
  #retryAt(fire: Fire): number | null {
    if (!this.active || fire.attempt >= this.row.max_retries) return null;
    return this.#cron.now() + this.row.backoff_ms * 2 ** fire.attempt;
  }

  /** Settle a run row (with retry_at when a retry is due later), emit job.settled. */
  async #finish(fire: Fire, key: Key, ok: boolean, exitCode: number | null, cancelled = false): Promise<void> {
    const retired = isTerminal(this.inspect().status);
    // A run cut short by cancel (of the job, whose cascade settles the run before the job
    // retires, or of the process itself) is final: `failed` with no retry_at is never retried.
    const status = ok ? "succeeded" : "failed";
    const retryAt = ok || retired || cancelled ? null : this.#retryAt(fire);
    await this.#cron.settle(key, { status, exit_code: exitCode }, retryAt);
    if (ok && this.row.retries !== 0) await this.persist({ retries: 0 });
    if (retryAt !== null) await this.persist({ retries: this.row.retries + 1 });
    this.#activeRun = null;
    this.#activeKey = null;
    this.sync([{ type: "job.settled", data: { scheduledFor: fire.scheduledFor, outcome: ok ? "succeeded" : "failed", exitCode } }]);
    if (retryAt !== null) this.#cron.retryAt(retryAt);
  }
}

export function createCron(deps: CronDeps): CronRuntime {
  const now = deps.now ?? Date.now;
  const origin: Origin = deps.origin ?? "local";
  /** Current incarnation per job id. A retired job revived by register keeps its id `job:<id>` (a new lifetime). */
  const jobs = new Map<string, JobMachine>();
  const facades = new WeakMap<JobMachine, Job>();
  /** Earliest known future retry_at; the timer wakes for it. */
  let retryWake: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let opened = false;
  let chain: Promise<void> = Promise.resolve();
  let onVisible: (() => void) | null = null;
  let offNet: (() => void) | null = null;
  const onError = deps.onError ?? defaultOnError;
  const source: ControllerId = deps.source ?? "machine:main";
  const globalTarget = globalThis as Partial<OnlineTarget>;
  const reporter = createReporter({
    db: deps.db,
    net: deps.net,
    now,
    random: deps.random ?? Math.random,
    emit: (events) => {
      if (deps.state.get(source)) deps.state.commit(source, {}, events);
    },
    onError,
    target: deps.onlineTarget ?? (typeof globalTarget.addEventListener === "function" ? (globalThis as unknown as OnlineTarget) : undefined),
  });

  const settle = async (key: RunKey, outcome: RunOutcome, retryAt: number | null = null): Promise<boolean> => {
    if (!reporter.enabled()) return deps.db.runSettle(key, outcome, retryAt);
    const settled = await deps.db.outboxAppendInSettle(key, outcome, retryAt, reporter.maxQueue());
    if (settled) reporter.kick("settle");
    return settled;
  };

  /** Scheduler work (open, ticks) runs one at a time. */
  const serial = (work: () => Promise<void>): Promise<void> => {
    const next = chain.then(work);
    chain = next.catch(() => {});
    return next;
  };

  const arm = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (closed || !opened) return;
    let due = Infinity;
    for (const job of jobs.values()) if (job.active && job.row.next_run !== null) due = Math.min(due, job.row.next_run);
    if (retryWake !== null) due = Math.min(due, retryWake);
    if (due === Infinity) return;
    timer = setTimeout(() => void tick(), Math.min(MAX_DELAY, Math.max(0, due - now())));
  };

  const scheduler: Scheduler = {
    deps,
    now,
    closed: () => closed,
    arm,
    leaseMs: deps.leaseMs ?? 30_000,
    onError,
    settle,
    retryAt: (at) => {
      retryWake = retryWake === null ? at : Math.min(retryWake, at);
      arm();
    },
  };

  /** Durable retries: enqueue every due retry row, and arm for the next future one. */
  const pendingRetries = async (): Promise<void> => {
    const t = now();
    for (const run of await deps.db.runsPendingRetry(t)) jobs.get(run.job_id)?.retry(run);
    retryWake = null;
    for (const run of await deps.db.runsPendingRetry(Number.MAX_SAFE_INTEGER)) {
      if (run.retry_at !== null && run.retry_at > t) {
        retryWake = run.retry_at;
        break;
      }
    }
  };

  const recoverExpired = async (): Promise<void> => {
    for (const run of await deps.db.runsExpired()) {
      const job = jobs.get(run.job_id);
      // A clock jump or stalled timer can make this tab's own live run look expired
      // before its heartbeat renews the lease; this guard keeps it running.
      if (job && run.lease_tab === deps.tabId && job.owns(run)) continue;
      if (job) await job.recover(run);
      else await settle(run, { status: "failed" });
    }
  };

  /** Runs left `running` by a previous machine (another tab id): their processes were reaped. */
  const recoverOrphaned = async (): Promise<void> => {
    for (const job of [...jobs.values()]) {
      for (const run of await deps.db.runHistory(job.row.id, ORPHAN_SCAN)) {
        if (run.status === "running" && run.lease_tab !== deps.tabId) await job.recover(run);
      }
    }
  };

  const tick = (): Promise<void> =>
    serial(async () => {
      if (closed) return;
      await recoverExpired();
      await pendingRetries();
      const t = now();
      for (const job of [...jobs.values()]) await job.tick(t);
      arm();
    });

  const adopt = (row: JobRow): JobMachine => {
    const job = new JobMachine(scheduler, row, `job:${row.id}`);
    jobs.set(row.id, job);
    return job;
  };

  /** Bring a stored row back as a controller in the row's status, without rewriting the row. */
  const restore = async (row: JobRow): Promise<void> => {
    const job = adopt(row);
    job.silent = true;
    try {
      if (row.status === "cancelled") await job.cancel("restore");
      else if (row.status !== "idle") {
        await job.start("restore");
        if (row.status === "paused") await job.pause("restore");
      }
    } finally {
      job.silent = false;
    }
  };

  const facade = (job: JobMachine): Job => {
    const known = facades.get(job);
    if (known) return known;
    const control = (verb: Verb) => async (reason?: string): Promise<Snapshot<"job">> => {
      const op: Op = reason === undefined ? { op: "control", verb, target: job.id } : { op: "control", verb, target: job.id, reason };
      await deps.dispatch(envelope(op, origin, now()));
      return job.inspect();
    };
    const made: Job = {
      id: job.id,
      kind: "job",
      caps: job.caps,
      start: control("start"),
      pause: control("pause"),
      resume: control("resume"),
      cancel: control("cancel"),
      inspect: job.inspect,
      observe: job.observe,
      run: async () => {
        const { target } = await deps.dispatch(envelope({ op: "cron.run", id: job.row.id }, origin, now()));
        const proc = target === null ? undefined : deps.state.get(target as ControllerId<"process">);
        if (!proc) throw new ControllerError("not-found", job.id, `run of ${job.id} has no process`);
        return proc.inspect();
      },
      history: (limit = 50) => deps.db.runHistory(job.row.id, limit),
    };
    facades.set(job, made);
    return made;
  };

  const lookup = (id: string): JobMachine => {
    const job = jobs.get(id);
    if (!job) throw new ControllerError("not-found", `job:${id}`, `no job ${id}`);
    return job;
  };

  const handleRegister = async (op: Extract<Op, { readonly op: "cron.register" }>, env: OpEnvelope): Promise<ControllerId> => {
    const spec = op.spec;
    parseSchedule(spec.schedule, spec.tz); // reject a bad schedule before touching anything
    if (spec.grants !== undefined && !isGrants(spec.grants)) throw new TypeError(`job ${spec.id}: invalid grants (store namespaces starting with "__" are reserved)`);
    const start = op.start !== false;
    const live = jobs.get(spec.id);
    if (live && !isTerminal(live.inspect().status)) {
      const before = specFromRow(live.row);
      const after = specFromRow(rowFromSpec(spec, live.row, now()));
      const changed = SPEC_FIELDS.filter((f) => JSON.stringify(before[f]) !== JSON.stringify(after[f]));
      if (changed.length > 0) {
        const row = rowFromSpec(spec, live.row, now());
        const moved = changed.includes("schedule") || changed.includes("tz");
        await live.persist({ ...row, next_run: live.active && moved ? parseSchedule(row.schedule, row.tz).next(now()) : live.row.next_run });
        const data: Record<string, unknown> = { job: spec.id, schedule: after.schedule, catchUp: after.catchUp };
        for (const f of changed) if (f !== "schedule" && f !== "catchUp") data[f] = after[f];
        live.sync([{ type: "job.updated", data: data as EventMap["job.updated"] }]);
      }
      if (start && live.inspect().status === "idle") await live.start("cron.register");
      arm();
      return live.id;
    }
    const stored = live?.row ?? (await deps.db.jobGet(spec.id));
    const row = rowFromSpec(spec, stored, now());
    const fresh: JobRow = { ...row, status: "idle", next_run: parseSchedule(row.schedule, row.tz).next(now()), retries: 0 };
    await deps.db.jobUpsert(fresh);
    const job = adopt(fresh);
    if (start) await job.start("cron.register");
    return job.id;
  };

  const handleRun = async (op: Extract<Op, { readonly op: "cron.run" }>): Promise<ControllerId> => {
    const job = lookup(op.id);
    if (isTerminal(job.inspect().status)) throw new ControllerError("invalid-transition", job.id, `cannot run ${job.id}: it is ${job.inspect().status}`);
    return new Promise<ControllerId<"process">>((resolve, reject) => {
      job.enqueue({ scheduledFor: now(), attempt: 0, reason: "manual", started: { resolve, reject } });
    });
  };

  const control = async (op: Extract<Op, { readonly op: "control" }>): Promise<ControllerId> => {
    const job = jobs.get(op.target.slice("job:".length));
    if (!job) throw new ControllerError("not-found", op.target, `${op.target} is not a job`);
    await job[op.verb](op.reason);
    arm();
    return job.id;
  };

  const controller: CronController = {
    register: async (input: JobInput, options?: { readonly start?: boolean }): Promise<Job> => {
      const spec: JobSpec = { ...input, command: toCommand(input.command) };
      const op: Op = options?.start === false ? { op: "cron.register", spec, start: false } : { op: "cron.register", spec };
      await deps.dispatch(envelope(op, origin, now()));
      return facade(lookup(spec.id));
    },
    get: (id) => {
      const job = jobs.get(id);
      return job ? facade(job) : undefined;
    },
    list: () => [...jobs.values()].map(facade),
    remove: async (id) => {
      const job = jobs.get(id);
      if (job && !isTerminal(job.inspect().status)) await facade(job).cancel("remove");
      job?.close();
      jobs.delete(id);
      await deps.db.jobDelete(id);
    },
    export: async () => (await deps.db.jobList()).map(specFromRow),
    report: (options: ReportOptions | null) => reporter.configure(options),
    observe: (listener) => {
      let last = "";
      const emit = (): void => {
        const snaps = [...jobs.values()].map((j) => j.inspect());
        const key = snaps.map((s) => `${s.id}@${s.rev}`).join(",");
        if (key === last) return;
        last = key;
        listener(snaps);
      };
      return deps.state.subscribe(emit);
    },
  };

  return {
    controller,
    handlers: { "cron.register": handleRegister, "cron.run": handleRun },
    control,
    open: (options) =>
      serial(async () => {
        if (closed) return;
        for (const row of await deps.db.jobList()) {
          const live = jobs.get(row.id);
          if (!live || isTerminal(live.inspect().status)) {
            if (!live || row.status !== "cancelled") await restore(row);
          }
        }
        opened = true;
        if (options?.restored === true) await recoverOrphaned(); // 0: the restore REAPed every process
        await recoverExpired(); // 1
        await pendingRetries(); // 1b: durable retries that came due while closed
        const t = now();
        for (const job of [...jobs.values()]) await job.catchUp(t); // 2
        arm(); // 3
        const doc = (globalThis as { document?: Document }).document;
        if (doc && onVisible === null) {
          onVisible = () => {
            if (doc.visibilityState === "visible") wake();
          };
          doc.addEventListener("visibilitychange", onVisible);
        }
        // A 2xx from any request means the network is back: retry a send that failed offline.
        offNet ??= deps.state.events.subscribe(
          (event) => {
            if (event.type === "request.response" && event.data.httpStatus >= 200 && event.data.httpStatus < 300) reporter.kick("net");
          },
          { filter: { types: ["request.response"] } },
        );
        reporter.start();
      }),
    wake,
    close: () => {
      closed = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      for (const job of jobs.values()) job.close();
      const doc = (globalThis as { document?: Document }).document;
      if (doc && onVisible) doc.removeEventListener("visibilitychange", onVisible);
      onVisible = null;
      offNet?.();
      offNet = null;
      reporter.stop();
    },
    flushReport: () => reporter.flush(),
  };

  function wake(): void {
    void tick();
  }
}
