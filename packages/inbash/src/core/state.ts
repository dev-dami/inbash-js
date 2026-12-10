/**
 * RuntimeState: the one registry every controller registers with, and the
 * one commit point for snapshot changes. It owns the EventStream.
 *
 *   commit(id, next, events)  ->  seq assigned, snapshot replaced, events appended,
 *                                 listeners notified (state first, then events),
 *                                 all synchronously in one call.
 *
 * Because state and events move together, a UI that reads `getSnapshot()` after
 * an event with seq N always sees `snapshot.seq >= N`.
 */
import type { AnyController, AnySnapshot, Controller, ControllerId, Kind, Listener, Snapshot, Unsubscribe } from "./controller.ts";
import type { EventMap, EventStream, EventType, RuntimeEvent } from "./events.ts";

/** Immutable view of everything. New object exactly when `seq` changes. */
export interface RuntimeSnapshot {
  readonly seq: number;
  readonly controllers: ReadonlyMap<ControllerId, AnySnapshot>;
}

export interface RuntimeState {
  readonly get: <K extends Kind>(id: ControllerId<K>) => Controller<K> | undefined;
  readonly list: <K extends Kind>(kind?: K) => readonly Controller<K>[];
  /** Children of a controller (runs of a job, requests of a process). */
  readonly children: (id: ControllerId) => readonly AnyController[];
  readonly getSnapshot: () => RuntimeSnapshot;
  readonly subscribe: (listener: Listener<RuntimeSnapshot>) => Unsubscribe;
  readonly events: EventStream;
}

/** An event to append in a commit; seq/at/source are filled by the state. */
export type PendingEvent = { [T in EventType]: { readonly type: T; readonly data: EventMap[T] } }[EventType];

/**
 * @internal Write side, handed to controllers at construction. Never exported
 * from the package entry: only controllers mutate state.
 */
export interface StateWriter extends RuntimeState {
  readonly register: <K extends Kind>(controller: Controller<K>, initial: Omit<Snapshot<K>, "rev" | "seq">) => Snapshot<K>;
  readonly commit: <K extends Kind>(
    id: ControllerId<K>,
    patch: Partial<Omit<Snapshot<K>, "id" | "kind" | "rev" | "seq">>,
    events: readonly PendingEvent[],
  ) => Snapshot<K>;
  /** Drop terminal controllers older than `keepMs` from the live map (history keeps their events). */
  readonly evict: (keepMs: number) => number;
}

export interface StateOptions {
  /** Events kept in memory for `tail` and `subscribe({ since })`. Default 5_000. */
  readonly retain?: number;
  readonly now?: () => number;
  /** Mirror committed events to durable storage (the SQLite `events` table). */
  readonly sink?: (events: readonly RuntimeEvent[]) => void;
}

export function createState(options?: StateOptions): StateWriter {
  void options;
  throw new Error("not implemented");
}
