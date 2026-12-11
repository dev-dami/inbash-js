"use client";
import type { Controller, EventFilter, EventStream, RuntimeEvent } from "@dev-dami/inbash";
import { useMemo, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { useController } from "./controller.tsx";
import { useRuntime } from "./runtime.tsx";

const EMPTY: readonly RuntimeEvent[] = [];
const getEmpty = (): readonly RuntimeEvent[] => EMPTY;

export interface EventsOptions {
  /** Deliver events with `seq > since`, replaying retained ones first. Default 0 (everything retained). */
  readonly since?: number;
  readonly filter?: EventFilter;
  /** Keep at most this many, newest last. Default 1000. */
  readonly limit?: number;
}

interface Feed {
  readonly get: () => readonly RuntimeEvent[];
  readonly subscribe: (onChange: () => void) => () => void;
}

// One buffer per (stream, since, filter, limit). Resubscribing (StrictMode,
// a new listener) continues from the last seq seen, so nothing repeats.
function createFeed(stream: EventStream, since: number, filter: EventFilter | undefined, limit: number): Feed {
  let items = EMPTY;
  let last = since;
  return {
    get: () => items,
    subscribe: (onChange) =>
      stream.subscribe(
        (event) => {
          if (event.seq <= last) return;
          last = event.seq;
          items = [...items, event].slice(-limit);
          onChange();
        },
        filter ? { since: last, filter } : { since: last },
      ),
  };
}

/** Events from the nearest provider's stream, in seq order, oldest first. Empty on the server. */
export function useEvents(options: EventsOptions = {}): readonly RuntimeEvent[] {
  const { events } = useRuntime();
  const { since = 0, filter, limit = 1000 } = options;
  const filterKey = JSON.stringify(filter ?? null);
  // filter is keyed by value so an inline object literal does not resubscribe each render.
  const feed = useMemo(() => createFeed(events, since, filter, limit), [events, since, filterKey, limit]);
  return useSyncExternalStore(feed.subscribe, feed.get, getEmpty);
}

export interface EventLogProps extends EventsOptions {
  /** Row content; defaults to `#seq type source`. */
  readonly children?: (event: RuntimeEvent) => ReactNode;
}

/** The ordered event stream as a list. Rows carry `data-seq`, `data-type` and `data-source`. */
export function EventLog({ children, ...options }: EventLogProps): ReactNode {
  const events = useEvents(options);
  return (
    <ol data-inbash="event-log">
      {events.map((event) => (
        <li key={event.seq} data-seq={event.seq} data-type={event.type} data-source={event.source}>
          {children ? children(event) : `#${event.seq} ${event.type} ${event.source}`}
        </li>
      ))}
    </ol>
  );
}

export interface ProcessOutputProps {
  /** The process to show, e.g. one returned by `runtime.exec(...)`. */
  readonly exec: Controller<"process">;
  /** Keep at most this many chunks. Default 2000. */
  readonly limit?: number;
}

/** A process's streamed output. Each chunk is a span with `data-stream="stdout" | "stderr"`. */
export function ProcessOutput({ exec, limit = 2000 }: ProcessOutputProps): ReactNode {
  const snapshot = useController(exec);
  const chunks = useEvents({ filter: { source: exec.id, types: ["process.output"] }, limit });
  return (
    <pre data-kind="process" data-status={snapshot.status} aria-label={snapshot.label}>
      {chunks.map((event) =>
        event.type === "process.output" ? (
          <span key={event.seq} data-stream={event.data.stream}>
            {event.data.text}
          </span>
        ) : null,
      )}
    </pre>
  );
}
