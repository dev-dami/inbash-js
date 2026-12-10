/**
 * The runtime's event log: in-memory state plus a mirror of every committed batch in
 * the db `events` table, pruned to `persist` rows. `history` reads the db once it is
 * open (this session and previous ones), the in-memory ring before that.
 *
 * Epoch: sink batches carry the epoch they were queued in. `rebase` re-stamps the
 * pre-open events (create-time registrations) and sinks them again under new seqs, so
 * the batches queued before it are stale: it bumps the epoch first and they are dropped.
 */
import { matches, type EventStream, type RuntimeEvent } from "../../core/events.ts";
import { createState, type StateWriter } from "../../core/state.ts";
import type { Db } from "../db/index.ts";
import type { LazyDb } from "./db.ts";

/** Events kept in the SQLite `events` table when `persist` is unset. */
const DEFAULT_PERSIST = 10_000;

export interface EventLogOptions {
  readonly db: Pick<LazyDb, "db" | "ready" | "opened">;
  readonly retain?: number | undefined;
  readonly persist?: number | undefined;
  readonly onError: (error: unknown) => void;
}

export interface EventLog {
  readonly state: StateWriter;
  readonly events: EventStream;
  /** Continue the seq space above `maxSeq` (the highest persisted seq), dropping stale batches. */
  readonly rebase: (maxSeq: number) => void;
  /** Wait until every batch queued so far is in the db, including batches queued while waiting. */
  readonly drained: () => Promise<void>;
}

export function createEventLog(options: EventLogOptions): EventLog {
  const { onError } = options;
  const db: Db = options.db.db;
  const persistKeep = options.persist ?? DEFAULT_PERSIST;
  let epoch = 0;
  let persisted: Promise<void> = Promise.resolve();

  const drained = async (): Promise<void> => {
    for (let tail = persisted; ; tail = persisted) {
      await tail;
      if (tail === persisted) return;
    }
  };
  const sink = (events: readonly RuntimeEvent[]): void => {
    const last = events[events.length - 1];
    if (last === undefined) return;
    const queuedIn = epoch;
    persisted = persisted
      .then(async () => {
        // Wait for the open (and its rebase); a failed open was already reported by start().
        if (!(await options.db.ready.then(() => true, () => false))) return;
        if (queuedIn !== epoch) return;
        await db.eventAppend(events);
        if (last.seq > persistKeep) await db.eventPrune(last.seq - persistKeep);
      })
      .catch(onError);
  };
  const state = createState({ ...(options.retain === undefined ? {} : { retain: options.retain }), sink, onError });

  const events: EventStream = {
    seq: () => state.events.seq(),
    subscribe: (listener, opts) => state.events.subscribe(listener, opts),
    tail: (limit, filter) => state.events.tail(limit, filter),
    history: async ({ after = 0, limit, filter }) => {
      if (options.db.opened() === null) return state.events.history({ after, limit, ...(filter === undefined ? {} : { filter }) });
      await drained();
      const rows = await db.eventRange({ after, limit: filter === undefined ? limit : limit * 4, ...(filter?.types === undefined ? {} : { types: filter.types }) });
      return (filter === undefined ? rows : rows.filter((e) => matches(e, filter))).slice(0, limit);
    },
  };

  const rebase = (maxSeq: number): void => {
    if (maxSeq <= 0) return;
    epoch++;
    state.rebase(maxSeq);
  };

  return { state, events, rebase, drained };
}
