/**
 * The controller contract. Every runtime piece (the machine, a process, a cron
 * job, a store namespace, a network request) is a Controller with the same six
 * verbs and the same snapshot shape. Only `detail` and the verb *semantics*
 * differ per kind, and the semantics are spelled out in the type (`Semantics`).
 *
 *   start   idle -> running
 *   pause   running -> paused
 *   resume  paused -> running
 *   cancel  idle|running|paused -> cancelled   (terminal; cascades to children)
 *   inspect current Snapshot (sync, referentially stable until it changes)
 *   observe subscribe to Snapshot changes
 *
 * Rules that hold for every kind:
 *  - Verbs resolve once the transition is committed to RuntimeState (and an
 *    event carries it), not when the work finishes.
 *  - A verb whose controller reaches a terminal status while it is in flight
 *    resolves with that terminal snapshot; check snapshot.status.
 *  - A verb that is invalid in the current status rejects with
 *    ControllerError("invalid-transition"); it never silently no-ops.
 *  - cancel always wins; it preempts an in-flight start/pause/resume via
 *    AbortSignal (that verb rejects ControllerError("cancelled")), and a
 *    concurrent second cancel returns the same promise.
 *  - cancel cascades to children (structured, like an Effect fiber); pause and
 *    resume never cascade. Pausing a cron job does not pause its running process.
 *  - Terminal statuses (succeeded, failed, cancelled) are final for that lifetime; a terminal id may be re-registered as a new lifetime.
 *  - `inspect` and `observe` are bound, so `useSyncExternalStore(c.observe, c.inspect)` works.
 */
import type { Command } from "./command.ts";

/** The five controller kinds. `machine` is the boot controller; the other four map to exec, cron, store, net. */
export type Kind = "machine" | "process" | "job" | "store" | "request";

/** `process:7`, `job:flight-search`, `store:flights`, `request:r19`, `machine:main`. */
export type ControllerId<K extends Kind = Kind> = `${K}:${string}`;

/** One lifecycle for every kind. Per-kind nuance lives in `detail`. */
export type Status = "idle" | "running" | "paused" | "succeeded" | "failed" | "cancelled";
export type TerminalStatus = "succeeded" | "failed" | "cancelled";

export type Verb = "start" | "pause" | "resume" | "cancel";

/**
 * What each verb really does, per kind. `false` would mean "not supported":
 * the method's type becomes `never` and calling it is a compile error, so no
 * kind ever fakes a verb. Today every kind supports every verb, with the
 * meanings below (also the labels UIs show on buttons).
 */
export interface Semantics {
  machine: {
    /** Fetch image, boot v86 (or restore overlay), wait for agent READY. */
    start: "boot";
    /** v86 `stop()`: the whole CPU halts; every guest process and guest timer freezes. Cron holds due runs until resume. */
    pause: "halt-cpu";
    /** v86 `run()`; held due runs fire, subject to catch-up policy. */
    resume: "run-cpu";
    /** Flush overlay + db, destroy emulator. Every process child is cancelled. */
    cancel: "shutdown";
  };
  process: {
    /** `RUN <id> <b64 script>` over serial: the guest agent writes cmd.sh and runs `setsid sh cmd.sh`. */
    start: "spawn";
    /** `kill -STOP -<pgid>`: the whole process group stops in the guest. */
    pause: "SIGSTOP";
    /** `kill -CONT -<pgid>`. */
    resume: "SIGCONT";
    /** `kill -TERM -<pgid>`, then `kill -KILL` after `graceMs` (default 2000). */
    cancel: "SIGTERM-then-SIGKILL";
  };
  job: {
    /** Persist status=active, compute next_run, arm the scheduler. */
    start: "arm";
    /** Persist status=paused. No new runs. A run already executing continues. */
    pause: "disarm";
    /** Persist status=active, next_run recomputed from now. Fires skipped while paused are recorded as `skipped`, never caught up. */
    resume: "rearm";
    /** Persist status=cancelled (row kept for audit), cancel the active run. `cron.register` with the same id revives it. */
    cancel: "retire";
  };
  store: {
    /** Open the namespace: ensure rows exist, start the TTL sweep for it. */
    start: "open";
    /** Freeze writes: set/delete reject with StoreError("frozen"); reads keep working. Used for consistent export and leader hand-off. */
    pause: "freeze-writes";
    /** Writes accepted again. Nothing was queued while frozen. */
    resume: "thaw";
    /** Close this handle. Data stays on disk; `runtime.store(ns)` opens a fresh handle. Deleting data is `store.clear()`, a data op. */
    cancel: "close";
  };
  request: {
    /** Policy check, dedup/cache lookup, then `fetch`. */
    start: "dispatch";
    /** Queued: not dispatched. Streaming: stop pulling the body (backpressure; the server may time out). Headers already received stay. */
    pause: "hold";
    /** Dispatch or resume pulling. */
    resume: "release";
    /** `AbortController.abort()`; coalesced waiters on the same key get their own abort only if they were the last waiter. */
    cancel: "abort";
  };
}

export type Caps<K extends Kind> = { readonly [V in Verb]: Semantics[K][V] | false };

export interface SerializedError {
  readonly name: string;
  readonly code: string;
  readonly message: string;
  readonly data?: Readonly<Record<string, string | number | boolean | null>>;
}

/** Signals the guest agent understands. */
export type Signal = "STOP" | "CONT" | "TERM" | "KILL" | "INT" | "HUP";

export type MachinePhase = "fetching-image" | "booting" | "restoring" | "ready" | "halted" | "down";

/** The agent-trust uid pool: `free` is size minus live runs minus quarantined uids (the guest's last report). */
export interface PoolInfo {
  readonly size: number;
  readonly free: number;
  readonly quarantined: number;
}

export interface MachineDetail {
  readonly phase: MachinePhase;
  readonly memoryBytes: number;
  readonly image: { readonly id: string; readonly bytesFetched: number; readonly bytesTotal: number | null };
  readonly bootMs: number | null;
  /** ms from start to the agent's answer after a snapshot restore; null after a cold boot. */
  readonly restoreMs: number | null;
  /**
   * Why the last snapshot candidate was skipped (it failed to load or restore) before the next
   * candidate or the cold boot took over; null/absent: none was.
   */
  readonly restoreFallback?: { readonly candidate: "session" | "golden"; readonly reason: string } | null;
  /** A snapshot restore failed once and the retry on the same blob succeeded. */
  readonly restoreRetried?: boolean;
  /** The last snapshot save that failed (e.g. ENOSPC); the snapshot of that kind is stale. null/absent: none. */
  readonly saveError?: { readonly kind: "session" | "golden"; readonly reason: string } | null;
  readonly role: "leader" | "follower";
  /** The agent-trust uid pool; absent until the image's size is known. */
  readonly pool?: PoolInfo;
}

export interface ProcessDetail {
  readonly pid: number | null;
  readonly exitCode: number | null;
  readonly signal: Signal | null;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly startedAt: number | null;
  readonly endedAt: number | null;
}

export interface JobDetail {
  readonly schedule: string;
  readonly nextRun: number | null;
  readonly lastRun: number | null;
  readonly retries: number;
  readonly catchUp: CatchUp;
  /** Process controller of the run in flight, if any. */
  readonly activeRun: ControllerId<"process"> | null;
  /** Fires that were due while the tab was closed and not run (policy said skip, or over `maxCatchUp`). */
  readonly missed: number;
  /** Fires that came due while paused (never caught up). */
  readonly skipped: number;
}

/**
 * false: skip every missed fire. true: run once for all missed fires (coalesced).
 * { max }: run each missed fire in order, at most `max`, oldest dropped first.
 */
export type CatchUp = boolean | { readonly max: number };

export interface StoreDetail {
  readonly namespace: string;
  readonly keys: number;
  readonly bytes: number;
  readonly lastWriteAt: number | null;
}

export type RequestPhase = "queued" | "headers" | "body" | "done";
export type CacheOutcome = "hit" | "miss" | "bypass" | "coalesced" | "stale";

export interface RequestDetail {
  readonly method: string;
  readonly url: string;
  readonly origin: "host" | "guest";
  readonly phase: RequestPhase;
  readonly httpStatus: number | null;
  readonly bytes: number;
  readonly cache: CacheOutcome | null;
  /** Set when policy denied the request; status is then `failed`. */
  readonly blockedBy: string | null;
}

export interface DetailOf {
  machine: MachineDetail;
  process: ProcessDetail;
  job: JobDetail;
  store: StoreDetail;
  request: RequestDetail;
}

/** The one snapshot shape. Immutable; a new object exactly when `rev` changes. */
export interface Snapshot<K extends Kind = Kind> {
  readonly id: ControllerId<K>;
  readonly kind: K;
  readonly status: Status;
  /** Per-controller revision, +1 on every change. */
  readonly rev: number;
  /** Global event `seq` of the change that produced this snapshot. */
  readonly seq: number;
  /** ms epoch of the last status change. */
  readonly since: number;
  readonly parent: ControllerId | null;
  /** Short label for UIs (`describe(command)`, url, namespace, job id). */
  readonly label: string;
  /** The data that started this controller, when there is one (process, job). */
  readonly command: Command | null;
  readonly error: SerializedError | null;
  readonly detail: DetailOf[K];
}

export type AnySnapshot = { [K in Kind]: Snapshot<K> }[Kind];

export type Listener<T> = (value: T) => void;
export type Unsubscribe = () => void;

type VerbFn<K extends Kind, V extends Verb> = Semantics[K][V] extends false
  ? never
  : (reason?: string) => Promise<Snapshot<K>>;

export interface Controller<K extends Kind = Kind> {
  readonly id: ControllerId<K>;
  readonly kind: K;
  readonly caps: Caps<K>;
  readonly start: VerbFn<K, "start">;
  readonly pause: VerbFn<K, "pause">;
  readonly resume: VerbFn<K, "resume">;
  readonly cancel: VerbFn<K, "cancel">;
  readonly inspect: () => Snapshot<K>;
  readonly observe: (listener: Listener<Snapshot<K>>) => Unsubscribe;
}

export type AnyController = { [K in Kind]: Controller<K> }[Kind];

/**
 * The legal transitions, as data. Implementations and tests share this table;
 * UIs use it (with `caps`) to enable buttons.
 */
export const TRANSITIONS: { readonly [V in Verb]: { readonly from: readonly Status[]; readonly to: Status } } = {
  start: { from: ["idle"], to: "running" },
  pause: { from: ["running"], to: "paused" },
  resume: { from: ["paused"], to: "running" },
  cancel: { from: ["idle", "running", "paused"], to: "cancelled" },
};

const VERBS = Object.keys(TRANSITIONS) as Verb[];

export function isTerminal(status: Status): status is TerminalStatus {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

/** Verbs that are both supported (`caps`) and legal now (`TRANSITIONS`). */
export function availableVerbs<K extends Kind>(controller: Controller<K>): readonly Verb[] {
  const { status } = controller.inspect();
  return VERBS.filter((verb) => controller.caps[verb] !== false && TRANSITIONS[verb].from.includes(status));
}

/** Any thrown value as event-safe data. `code` comes from the error's own `code` when it has one. */
export function serializeError(error: unknown): SerializedError {
  if (!(error instanceof Error)) return { name: "Error", code: "error", message: String(error) };
  const code: unknown = (error as { code?: unknown }).code;
  return { name: error.name, code: typeof code === "string" ? code : "error", message: error.message };
}

export type ControllerErrorCode =
  | "invalid-transition"
  | "cancelled"
  | "unsupported"
  | "leader-lost"
  | "machine-down"
  | "timeout"
  | "not-found";

export class ControllerError extends Error {
  readonly code: ControllerErrorCode;
  readonly target: ControllerId;
  constructor(code: ControllerErrorCode, target: ControllerId, message: string) {
    super(message);
    this.name = "ControllerError";
    this.code = code;
    this.target = target;
  }
}
