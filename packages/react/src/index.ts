/**
 * @inbash/react: hooks over useSyncExternalStore, plus headless components.
 * "use client" is prepended to the built files (tsdown banner); every hook needs a browser.
 *
 * Every hook subscribes to exactly one thing: a controller's `observe`, the
 * RuntimeState, or the EventStream. Snapshots are referentially stable, so
 * re-renders happen only on real changes. Server snapshots are constant
 * ("not booted"), so Next.js SSR renders the idle state without touching v86.
 *
 * Stub note: React types are not installed yet (scaffold installs only
 * typescript). `Node` stands in for React.ReactNode until wave 3 adds
 * `@types/react`; the signatures are otherwise final.
 */
import type {
  AnySnapshot,
  BootOptions,
  Controller,
  ControllerId,
  Entry,
  EventFilter,
  Json,
  Kind,
  NetResponse,
  RequestSpec,
  Runtime,
  RuntimeEvent,
  Semantics,
  SetOptions,
  Snapshot,
  Verb,
} from "inbash";

/** Placeholder for React.ReactNode (see stub note). */
export type Node = unknown;

export interface InbashProviderProps {
  /** Pass a runtime you created, or options to boot one on mount (client only). */
  readonly runtime?: Runtime;
  readonly options?: BootOptions;
  readonly children?: Node;
}
export function InbashProvider(props: InbashProviderProps): Node {
  void props;
  throw new Error("not implemented");
}

/** The runtime from the nearest provider. Throws outside a provider; null while booting. */
export function useRuntime(): Runtime | null {
  throw new Error("not implemented");
}

/** The machine (boot) controller's snapshot: phase, image progress, role. */
export function useMachine(): Snapshot<"machine"> | null {
  throw new Error("not implemented");
}

/** One controller's snapshot, by handle or id. undefined until it exists. */
export function useSnapshot<K extends Kind>(target: Controller<K> | ControllerId<K>): Snapshot<K> | undefined {
  void target;
  throw new Error("not implemented");
}

/** All live controllers of a kind (or all), in registration order. */
export function useControllers<K extends Kind>(kind?: K): readonly Snapshot<K>[] {
  void kind;
  throw new Error("not implemented");
}

/** The last `limit` events matching `filter`, oldest first. */
export function useEvents(filter?: EventFilter, limit?: number): readonly RuntimeEvent[] {
  void filter;
  void limit;
  throw new Error("not implemented");
}

/** The verbs a controller supports and may take now, with their semantics labels. Drives buttons. */
export function useVerbs<K extends Kind>(
  target: Controller<K> | ControllerId<K>,
): readonly { readonly verb: Verb; readonly label: Semantics[K][Verb]; readonly run: () => Promise<void> }[] {
  void target;
  throw new Error("not implemented");
}

/** A store value with a setter. `status` is "loading" until the first read resolves. */
export function useStoreValue<T extends Json>(
  namespace: string,
  key: string,
): {
  readonly status: "loading" | "ready";
  readonly entry: Entry<T> | undefined;
  readonly set: (value: T, options?: SetOptions) => Promise<void>;
} {
  void namespace;
  void key;
  throw new Error("not implemented");
}

/** Dispatch a request when `spec` is non-null; re-dispatch when its canonical form changes. */
export function useRequest(spec: RequestSpec | null): {
  readonly snapshot: Snapshot<"request"> | undefined;
  readonly response: NetResponse | undefined;
} {
  void spec;
  throw new Error("not implemented");
}

// Headless components. They render semantic markup with data attributes
// (data-kind, data-status, data-verb) and no styles; the styled Inspector skin
// is a wave 3 design card with its own references and judge.

export interface ControllerProps<K extends Kind = Kind> {
  readonly target: Controller<K> | ControllerId<K>;
}

/** One button per available verb, labelled with its semantics (e.g. "Pause (SIGSTOP)"). */
export function Controls(props: ControllerProps): Node {
  void props;
  throw new Error("not implemented");
}

/** Streamed stdout/stderr of a process, stderr marked, virtualised past 2,000 lines. */
export function ProcessOutput(props: ControllerProps<"process">): Node {
  void props;
  throw new Error("not implemented");
}

/** Upcoming fires (nextFires), last runs, missed/skipped counts for a job. */
export function JobTimeline(props: ControllerProps<"job"> & { readonly upcoming?: number }): Node {
  void props;
  throw new Error("not implemented");
}

/** The ordered event stream, filterable, with seq numbers. */
export function EventLog(props: { readonly filter?: EventFilter; readonly limit?: number }): Node {
  void props;
  throw new Error("not implemented");
}

/** Tree of every controller (parent/child), each row with status and Controls. */
export function Inspector(props: { readonly render?: (snapshot: AnySnapshot) => Node }): Node {
  void props;
  throw new Error("not implemented");
}
