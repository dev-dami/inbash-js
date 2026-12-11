/**
 * One ordered event stream per runtime. RuntimeState is the only writer: every
 * snapshot change is committed together with the events that explain it, and
 * the commit assigns a gap-free, strictly increasing `seq`.
 *
 * In multi-tab mode the leader assigns `seq`; followers receive the same
 * stream over BroadcastChannel, so every tab sees one order.
 *
 * Every event is structured-clone and JSON safe (no Uint8Array, no functions).
 */
import type {
  CacheOutcome,
  CatchUp,
  ControllerId,
  Kind,
  MachinePhase,
  PoolInfo,
  RequestPhase,
  SerializedError,
  Signal,
  Status,
  Unsubscribe,
  Verb,
} from "./controller.ts";
import type { JobSpec, OpEnvelope } from "./ops.ts";

export interface EventMap {
  "controller.registered": { readonly kind: Kind; readonly parent: ControllerId | null; readonly label: string };
  "controller.transition": {
    readonly verb: Verb | null;
    readonly from: Status;
    readonly to: Status;
    readonly reason: string | null;
    readonly error: SerializedError | null;
  };
  /** An Op was accepted for execution. Replaying these in order reproduces intent. */
  "op.dispatched": { readonly envelope: OpEnvelope };
  "op.rejected": { readonly envelope: OpEnvelope; readonly error: SerializedError; /** Denials coalesced into this event (guest RPC), including it. */ readonly count?: number };

  "machine.phase": { readonly phase: MachinePhase; readonly detail: string | null };
  "machine.role": { readonly role: "leader" | "follower"; readonly tabId: string };
  /** The guest's agent-trust uid pool changed (size set from the image, or a quarantine count reported). */
  "machine.pool": PoolInfo;
  "machine.storage": { readonly usage: number; readonly quota: number; readonly persisted: boolean };

  /** An agent-trust exec found the uid pool full and joined the queue. `position` is 1-based, `depth` counts it. */
  "process.queued": { readonly position: number; readonly depth: number; readonly pool: PoolInfo };
  /** A queued exec left the queue: it got a uid slot, was cancelled, or hit queueTimeoutMs. */
  "process.dequeued": { readonly waitedMs: number; readonly outcome: "acquired" | "cancelled" | "timeout" };
  "process.spawned": { readonly pid: number };
  /** UTF-8 decoded, lossy. Raw bytes stay in the guest file /inbash/p/<id>/out|err. */
  "process.output": { readonly stream: "stdout" | "stderr"; readonly text: string; readonly offset: number };
  "process.exited": { readonly exitCode: number | null; readonly signal: Signal | null; readonly durationMs: number };
  "process.signalled": { readonly signal: Signal };

  "job.fired": {
    readonly scheduledFor: number;
    readonly run: ControllerId<"process">;
    readonly attempt: number;
    readonly reason: "schedule" | "catch-up" | "retry" | "manual";
  };
  "job.missed": { readonly count: number; readonly firstAt: number; readonly lastAt: number; readonly ran: number };
  "job.recovered": { readonly scheduledFor: number; readonly outcome: "retry" | "failed" };
  /** A fire came due while the job was paused or idle and was not run. */
  "job.skipped": { readonly job: string; readonly scheduledFor: number };
  /**
   * A register upserted an existing job with a different spec. `schedule` and
   * `catchUp` are always present; any other spec field appears only if it changed.
   */
  "job.updated": { readonly job: string; readonly schedule: string; readonly catchUp: CatchUp } & Partial<
    Pick<JobSpec, "command" | "tz" | "maxRetries" | "backoffMs" | "timeoutMs">
  >;
  "job.settled": { readonly scheduledFor: number; readonly outcome: "succeeded" | "failed"; readonly exitCode: number | null };
  /** A live run's heartbeat renew found the row no longer leased to this tab; another tab may run the fire. */
  "job.lease-lost": { readonly job: string; readonly run: ControllerId<"process"> | null };
  /** `cron.report`: the server acked `count` outbox rows; they are deleted. */
  "job.reported": { readonly count: number };
  /** `cron.report`: a send failed (`status` 0 = no HTTP response); the next try is not before `retryAt`. */
  "job.report-failed": { readonly status: number; readonly retryAt: number | null };
  /** `cron.report`: the outbox passed 2 x maxQueue and its `count` oldest rows were deleted unsent. */
  "job.report-dropped": { readonly count: number };

  "store.opened": { readonly ns: string; readonly keys: number; readonly bytes: number };
  "store.written": { readonly ns: string; readonly key: string; readonly op: "set" | "delete" | "expire" | "clear"; readonly rev: number };

  /** `runtime.fs.writeFile` finished: path, byte count and SHA-256 (hex) only, never the content. */
  "fs.write": { readonly path: string; readonly size: number; readonly sha256: string };

  "request.sent": { readonly method: string; readonly url: string };
  /** Cumulative bytes transferred so far in `phase`. */
  "request.progress": { readonly bytes: number; readonly phase: RequestPhase };
  "request.response": { readonly httpStatus: number; readonly cache: CacheOutcome; readonly bytes: number };
  "request.blocked": { readonly url: string; readonly rule: string };

  /**
   * Synthetic, never committed: events `from..to` (inclusive) are no longer
   * retained, so a reader asking for them gets this marker instead of a silent
   * hole. Its `seq` is `to` and its `source` is `machine:main`. It is delivered
   * whatever the subscriber's filter.
   */
  "stream.gap": { readonly from: number; readonly to: number };
}

export type EventType = keyof EventMap;

export interface RuntimeEventOf<T extends EventType> {
  readonly seq: number;
  /** ms epoch, leader clock. */
  readonly at: number;
  readonly source: ControllerId;
  readonly type: T;
  readonly data: EventMap[T];
}

export type RuntimeEvent = { [T in EventType]: RuntimeEventOf<T> }[EventType];

export interface EventFilter {
  readonly types?: readonly EventType[];
  readonly source?: ControllerId | readonly ControllerId[];
  readonly kind?: Kind;
}

export interface EventStream {
  /** Highest committed seq (0 before any event). */
  readonly seq: () => number;
  /**
   * Live subscription. With `since`, first replays retained events with
   * `seq > since` in order, then continues live with no gap or duplicate.
   * If `since` is older than the ring, a `stream.gap` event naming the lost
   * range comes first; read those events from `history` if the store kept them.
   */
  readonly subscribe: (
    listener: (event: RuntimeEvent) => void,
    options?: { readonly since?: number; readonly filter?: EventFilter },
  ) => Unsubscribe;
  /** Retained events, oldest first. The ring is bounded (`BootOptions.events.retain`). */
  readonly tail: (limit: number, filter?: EventFilter) => readonly RuntimeEvent[];
  /**
   * Persisted log (SQLite `events` table) for audit; survives reloads within retention.
   * When `after` is older than what is retained, the result starts with a `stream.gap`.
   */
  readonly history: (query: { readonly after?: number; readonly limit: number; readonly filter?: EventFilter }) => Promise<readonly RuntimeEvent[]>;
}

export function matches(event: RuntimeEvent, filter: EventFilter): boolean {
  if (filter.types && !filter.types.includes(event.type)) return false;
  if (filter.kind && !event.source.startsWith(`${filter.kind}:`)) return false;
  const { source } = filter;
  if (source === undefined) return true;
  return typeof source === "string" ? event.source === source : source.includes(event.source);
}

/**
 * @internal The ring and subscriber set behind an EventStream. RuntimeState is
 * its only writer: it `append`s at commit time (so replay sees the events at
 * once) and `deliver`s from its ordered queue. Each subscriber remembers the
 * last seq it saw, so replay and live delivery never overlap or leave a gap.
 */
export interface EventLog {
  readonly stream: EventStream;
  readonly append: (events: readonly RuntimeEvent[]) => void;
  readonly deliver: (event: RuntimeEvent) => void;
  /** Continue at `seq` (RuntimeState `startSeq` / `rebase`): later events are above it; nothing before it is in the ring. */
  readonly rebase: (seq: number) => void;
  /**
   * Move every held event with seq > `after` up by `delta` (and `seq()` with them); returns
   * the re-stamped copies, oldest first. Subscribers past `after` move too, so none sees a copy twice.
   */
  readonly restamp: (after: number, delta: number) => readonly RuntimeEvent[];
}

interface Subscriber {
  readonly listener: (event: RuntimeEvent) => void;
  readonly filter: EventFilter | undefined;
  last: number;
  closed: boolean;
}

export interface EventLogOptions {
  readonly now?: () => number;
  /** Where listener errors go. They are never rethrown. */
  readonly onError?: (error: unknown) => void;
}

/** Default error report: `reportError` where it exists, else `console.error`. */
export function defaultOnError(error: unknown): void {
  if (typeof globalThis.reportError === "function") globalThis.reportError(error);
  else console.error(error);
}

export function createEventLog(retain: number, options: EventLogOptions = {}): EventLog {
  const size = Math.max(1, retain);
  const now = options.now ?? Date.now;
  const onError = options.onError ?? defaultOnError;
  const ring: RuntimeEvent[] = [];
  const subscribers = new Set<Subscriber>();
  let last = 0;
  /** Events held in the ring since the last rebase (the ring array itself may be sparse). */
  let count = 0;

  const oldest = (): number => Math.max(1, last - Math.min(count, size) + 1);
  const at = (seq: number): RuntimeEvent | undefined => (seq >= oldest() && seq <= last ? ring[(seq - 1) % size] : undefined);

  const deliverTo = (sub: Subscriber, event: RuntimeEvent): void => {
    if (sub.closed || event.seq <= sub.last) return;
    sub.last = event.seq;
    if (sub.filter && !matches(event, sub.filter)) return;
    call(sub, event);
  };

  const call = (sub: Subscriber, event: RuntimeEvent): void => {
    try {
      sub.listener(event);
    } catch (error) {
      onError(error);
    }
  };

  /** A `stream.gap` for `after+1 .. oldest-1`, or null when nothing was lost. */
  const gapAfter = (after: number): RuntimeEvent | null => {
    const from = after + 1;
    const to = Math.min(oldest(), last + 1) - 1;
    if (from > to) return null;
    return Object.freeze({ seq: to, at: now(), source: "machine:main", type: "stream.gap", data: Object.freeze({ from, to }) });
  };

  const stream: EventStream = {
    seq: () => last,
    subscribe(listener, options = {}) {
      const sub: Subscriber = { listener, filter: options.filter, last: options.since ?? last, closed: false };
      const gap = gapAfter(sub.last);
      if (gap) {
        sub.last = gap.seq;
        call(sub, gap);
      }
      // `last` is re-read every step: a listener may commit while we replay.
      for (let seq = Math.max(sub.last + 1, oldest()); seq <= last && !sub.closed; seq++) {
        const event = at(seq);
        if (event) deliverTo(sub, event);
      }
      if (!sub.closed) subscribers.add(sub);
      return () => {
        sub.closed = true;
        subscribers.delete(sub);
      };
    },
    tail(limit, filter) {
      const out: RuntimeEvent[] = [];
      for (let seq = last; seq >= oldest() && out.length < limit; seq--) {
        const event = at(seq);
        if (event && (!filter || matches(event, filter))) out.push(event);
      }
      return out.reverse();
    },
    // Without a durable store the history is the ring. The boot card wires SQLite.
    history({ after = 0, limit, filter }) {
      const out: RuntimeEvent[] = [];
      const gap = limit > 0 ? gapAfter(after) : null;
      if (gap) out.push(gap);
      for (let seq = Math.max(after + 1, oldest()); seq <= last && out.length < limit; seq++) {
        const event = at(seq);
        if (event && (!filter || matches(event, filter))) out.push(event);
      }
      return Promise.resolve(out);
    },
  };

  return {
    stream,
    append(events) {
      for (const event of events) {
        ring[(event.seq - 1) % size] = event;
        last = event.seq;
        count++;
      }
    },
    rebase(seq) {
      if (seq <= last) return;
      last = seq;
      count = 0;
    },
    restamp(after, delta) {
      if (!(delta > 0)) return [];
      const held: RuntimeEvent[] = [];
      for (let seq = Math.max(after + 1, oldest()); seq <= last; seq++) {
        const event = at(seq);
        if (event) held.push(Object.freeze({ ...event, seq: event.seq + delta }));
      }
      ring.length = 0;
      count = 0;
      last += delta;
      // Whoever already saw a pre-open event saw it under its old seq: skip its new copy.
      for (const sub of subscribers) if (sub.last > after) sub.last += delta;
      for (const event of held) {
        ring[(event.seq - 1) % size] = event;
        count++;
      }
      return held;
    },
    deliver(event) {
      for (const sub of subscribers) deliverTo(sub, event);
    },
  };
}
