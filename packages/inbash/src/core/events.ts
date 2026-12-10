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
import type { CacheOutcome, ControllerId, Kind, MachinePhase, SerializedError, Signal, Status, Unsubscribe, Verb } from "./controller.ts";
import type { OpEnvelope } from "./ops.ts";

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
  "op.rejected": { readonly envelope: OpEnvelope; readonly error: SerializedError };

  "machine.phase": { readonly phase: MachinePhase; readonly detail: string | null };
  "machine.role": { readonly role: "leader" | "follower"; readonly tabId: string };
  "machine.storage": { readonly usage: number; readonly quota: number; readonly persisted: boolean };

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
  "job.settled": { readonly scheduledFor: number; readonly outcome: "succeeded" | "failed"; readonly exitCode: number | null };

  "store.written": { readonly key: string; readonly op: "set" | "delete" | "expire" | "clear"; readonly rev: number };

  "request.sent": { readonly method: string; readonly url: string };
  "request.response": { readonly httpStatus: number; readonly cache: CacheOutcome; readonly bytes: number };
  "request.blocked": { readonly url: string; readonly rule: string };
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
   */
  readonly subscribe: (
    listener: (event: RuntimeEvent) => void,
    options?: { readonly since?: number; readonly filter?: EventFilter },
  ) => Unsubscribe;
  /** Retained events, oldest first. The ring is bounded (`BootOptions.events.retain`). */
  readonly tail: (limit: number, filter?: EventFilter) => readonly RuntimeEvent[];
  /** Persisted log (SQLite `events` table) for audit; survives reloads within retention. */
  readonly history: (query: { readonly after?: number; readonly limit: number; readonly filter?: EventFilter }) => Promise<readonly RuntimeEvent[]>;
}

export function matches(event: RuntimeEvent, filter: EventFilter): boolean {
  void event;
  void filter;
  throw new Error("not implemented");
}
