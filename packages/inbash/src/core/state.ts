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
 *
 * A commit made from inside a listener is applied at once but delivered after
 * the delivery in progress, so every listener sees commits in seq order.
 * Note: a runtime listener receives `getSnapshot()` as of delivery (drain) time,
 * so when commits nest it may already include later commits than the one being
 * delivered (`snapshot.seq` >= the event's seq). Controller observers get the
 * exact snapshot each commit produced.
 *
 * Snapshots, events and the runtime view are frozen. Listener and sink errors
 * go to `StateOptions.onError`; they never stop a commit or other listeners.
 */
import { ControllerError, isTerminal } from "./controller.ts";
import type { AnyController, AnySnapshot, Controller, ControllerId, Kind, Listener, Snapshot, Unsubscribe } from "./controller.ts";
import { createEventLog, defaultOnError } from "./events.ts";
import type { EventMap, EventStream, EventType, RuntimeEvent } from "./events.ts";

/** Immutable view of everything. New object exactly when `seq` changes (or `evict` drops a controller). */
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
  /** Adds the controller (rev 1, `since` = now) and commits `controller.registered`. A live id is unique; a terminal one may be re-registered (new lifetime: snapshot replaced, rev continues, observers by id kept). */
  readonly register: <K extends Kind>(controller: Controller<K>, initial: Omit<Snapshot<K>, "rev" | "seq" | "since">) => Snapshot<K>;
  /**
   * Every snapshot change carries at least one event that explains it; a
   * patch with no events throws. Events with an empty patch leave the
   * controller snapshot (and its identity) unchanged.
   */
  readonly commit: <K extends Kind>(
    id: ControllerId<K>,
    patch: Partial<Omit<Snapshot<K>, "id" | "kind" | "rev" | "seq">>,
    events: readonly PendingEvent[],
  ) => Snapshot<K>;
  /** Snapshot changes of one controller, in commit order. `Controller.observe` is built on it. */
  readonly observe: <K extends Kind>(id: ControllerId<K>, listener: Listener<Snapshot<K>>) => Unsubscribe;
  /** Drop terminal controllers older than `keepMs` from the live map (history keeps their events). */
  readonly evict: (keepMs: number) => number;
  /**
   * @internal Continue a persisted seq space: the next commit gets `max(seq, startSeq) + 1`.
   * Seqs never move back; events already committed keep theirs (boot calls this once the
   * db is open, after the create-time registrations).
   */
  readonly rebase: (startSeq: number) => void;
  /** @internal The current snapshot of `controller` (undefined once evicted or re-registered by another controller). */
  readonly snapshotOf: <K extends Kind>(controller: Controller<K>) => Snapshot<K> | undefined;
}

export interface StateOptions {
  /** Events kept in memory for `tail` and `subscribe({ since })`. Default 5_000. */
  readonly retain?: number;
  /** The seq before the first commit (a previous session's highest persisted seq). Default 0. */
  readonly startSeq?: number;
  readonly now?: () => number;
  /**
   * Mirror committed events to durable storage (the SQLite `events` table).
   * It runs after the commit is applied; if it throws, the error goes to
   * `onError` and the commit stands (state, ring and listeners stay in step).
   */
  readonly sink?: (events: readonly RuntimeEvent[]) => void;
  /** Where listener and sink errors go. Default `globalThis.reportError`, else `console.error`. */
  readonly onError?: (error: unknown) => void;
}

interface Entry {
  readonly controller: AnyController;
  snapshot: AnySnapshot;
  readonly observers: Set<Listener<AnySnapshot>>;
}

interface Delivery {
  readonly entry: Entry;
  /** The controller snapshot this commit produced, or null if it only added events. */
  readonly snapshot: AnySnapshot | null;
  readonly events: readonly RuntimeEvent[];
}

export function createState(options: StateOptions = {}): StateWriter {
  const now = options.now ?? Date.now;
  const onError = options.onError ?? defaultOnError;
  const log = createEventLog(options.retain ?? 5_000, { now, onError });
  const entries = new Map<ControllerId, Entry>();
  const kids = new Map<ControllerId, Set<ControllerId>>();
  const listeners = new Set<Listener<RuntimeSnapshot>>();
  const queue: Delivery[] = [];
  const startSeq = options.startSeq;
  let seq = startSeq !== undefined && Number.isFinite(startSeq) ? Math.max(0, Math.trunc(startSeq)) : 0;
  if (seq > 0) log.rebase(seq);
  /** The seq space below this belongs to a previous session; events above it were committed here. */
  let base = seq;
  let view: RuntimeSnapshot | null = null;
  let draining = false;

  const getSnapshot = (): RuntimeSnapshot =>
    (view ??= Object.freeze({ seq, controllers: readonlyMap(new Map([...entries].map(([id, entry]) => [id, entry.snapshot]))) }));

  const safely = <T>(listener: Listener<T>, value: T): void => {
    try {
      listener(value);
    } catch (error) {
      onError(error);
    }
  };

  const entryOf = (id: ControllerId): Entry => {
    const entry = entries.get(id);
    if (!entry) throw new ControllerError("not-found", id, `${id} is not registered`);
    return entry;
  };

  const link = (parent: ControllerId | null, child: ControllerId, add: boolean): void => {
    if (parent === null) return;
    const set = kids.get(parent) ?? new Set();
    if (add) set.add(child);
    else set.delete(child);
    kids.set(parent, set);
  };

  const drain = (): void => {
    if (draining) return;
    draining = true;
    try {
      for (let item = queue.shift(); item; item = queue.shift()) {
        const runtime = getSnapshot();
        for (const listener of listeners) safely(listener, runtime);
        const { snapshot } = item;
        if (snapshot) for (const observer of item.entry.observers) safely(observer, snapshot);
        for (const event of item.events) log.deliver(event);
      }
    } finally {
      draining = false;
    }
  };

  const write = (entry: Entry, patch: Partial<AnySnapshot>, pending: readonly PendingEvent[]): AnySnapshot => {
    const changed = Object.keys(patch).length > 0;
    if (changed && pending.length === 0) throw new Error(`commit to ${entry.snapshot.id} changes the snapshot without an event`);
    if (pending.length === 0) return entry.snapshot;
    const at = now();
    const source = entry.snapshot.id;
    const events = Object.freeze(pending.map((p) => Object.freeze({ seq: ++seq, at, source, type: p.type, data: p.data }) as RuntimeEvent));
    if (changed) {
      const prev = entry.snapshot;
      const since = patch.status !== undefined && patch.status !== prev.status ? at : prev.since;
      entry.snapshot = Object.freeze({ ...prev, since, ...patch, rev: prev.rev + 1, seq }) as AnySnapshot;
      if (entry.snapshot.parent !== prev.parent) {
        link(prev.parent, source, false);
        link(entry.snapshot.parent, source, true);
      }
    }
    view = null;
    log.append(events);
    if (options.sink) {
      try {
        options.sink(events);
      } catch (error) {
        onError(error);
      }
    }
    queue.push({ entry, snapshot: changed ? entry.snapshot : null, events });
    drain();
    return entry.snapshot;
  };

  return {
    events: log.stream,
    getSnapshot,
    get: <K extends Kind>(id: ControllerId<K>) => entries.get(id)?.controller as Controller<K> | undefined,
    list: <K extends Kind>(kind?: K) =>
      [...entries.values()].filter((e) => kind === undefined || e.controller.kind === kind).map((e) => e.controller as Controller<K>),
    children: (id) => [...(kids.get(id) ?? [])].flatMap((child) => entries.get(child)?.controller ?? []),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    observe<K extends Kind>(id: ControllerId<K>, listener: Listener<Snapshot<K>>) {
      const { observers } = entryOf(id);
      const observer = listener as unknown as Listener<AnySnapshot>;
      observers.add(observer);
      return () => observers.delete(observer);
    },
    snapshotOf<K extends Kind>(controller: Controller<K>) {
      const entry = entries.get(controller.id);
      return entry !== undefined && entry.controller === (controller as unknown as AnyController) ? (entry.snapshot as unknown as Snapshot<K>) : undefined;
    },
    rebase(startSeq) {
      if (!Number.isFinite(startSeq) || !(Math.trunc(startSeq) > base)) return;
      const delta = Math.trunc(startSeq) - base;
      const from = base;
      base = Math.trunc(startSeq);
      if (seq === from) {
        seq = base;
        log.rebase(seq);
        view = null;
        return;
      }
      // Pre-open events (create-time registrations) move above the persisted max and go to
      // the sink again under the new seqs; so do the snapshots committed with them.
      const moved = log.restamp(from, delta);
      seq += delta;
      for (const entry of entries.values()) {
        if (entry.snapshot.seq > from) entry.snapshot = Object.freeze({ ...entry.snapshot, seq: entry.snapshot.seq + delta });
      }
      view = null;
      if (options.sink && moved.length > 0) {
        try {
          options.sink(moved);
        } catch (error) {
          onError(error);
        }
      }
    },
    register<K extends Kind>(controller: Controller<K>, initial: Omit<Snapshot<K>, "rev" | "seq" | "since">) {
      const old = entries.get(controller.id);
      if (old && !isTerminal(old.snapshot.status)) throw new Error(`${controller.id} is already registered`);
      if (old) {
        link(old.snapshot.parent, controller.id, false);
        kids.delete(controller.id);
      }
      const snapshot = Object.freeze({ ...initial, rev: (old?.snapshot.rev ?? 0) + 1, seq: seq + 1, since: now() }) as Snapshot<K>;
      const entry: Entry = { controller: controller as unknown as AnyController, snapshot: snapshot as AnySnapshot, observers: old?.observers ?? new Set() };
      entries.set(controller.id, entry);
      link(snapshot.parent, controller.id, true);
      write(entry, {}, [{ type: "controller.registered", data: { kind: snapshot.kind, parent: snapshot.parent, label: snapshot.label } }]);
      return snapshot;
    },
    commit<K extends Kind>(id: ControllerId<K>, patch: Partial<Omit<Snapshot<K>, "id" | "kind" | "rev" | "seq">>, events: readonly PendingEvent[]) {
      return write(entryOf(id), patch as Partial<AnySnapshot>, events) as Snapshot<K>;
    },
    evict(keepMs) {
      const cutoff = now() - keepMs;
      let dropped = 0;
      for (const [id, { snapshot }] of entries) {
        if (!isTerminal(snapshot.status) || snapshot.since > cutoff) continue;
        entries.delete(id);
        link(snapshot.parent, id, false);
        kids.delete(id);
        dropped++;
      }
      if (dropped > 0) view = null;
      return dropped;
    },
  };
}

/** A ReadonlyMap view whose mutators do not exist (calling one throws TypeError). */
function readonlyMap<K, V>(map: Map<K, V>): ReadonlyMap<K, V> {
  const view: ReadonlyMap<K, V> = {
    get: (key) => map.get(key),
    has: (key) => map.has(key),
    get size() {
      return map.size;
    },
    forEach: (fn, thisArg?: unknown) => map.forEach((v, k) => fn.call(thisArg, v, k, view)),
    keys: () => map.keys(),
    values: () => map.values(),
    entries: () => map.entries(),
    [Symbol.iterator]: () => map[Symbol.iterator](),
  };
  return Object.freeze(view);
}
