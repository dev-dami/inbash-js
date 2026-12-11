/**
 * Test doubles for @dev-dami/inbash-react. Not shipped. They implement the inbash types
 * so the hooks are exercised through the same contract a real runtime offers.
 */
import { ControllerError, TRANSITIONS } from "@dev-dami/inbash";
import type {
  Caps,
  Controller,
  ControllerId,
  DetailOf,
  Entry,
  EventFilter,
  EventMap,
  EventStream,
  EventType,
  Json,
  Kind,
  Listener,
  RuntimeEvent,
  RuntimeSnapshot,
  RuntimeState,
  SetOptions,
  Snapshot,
  Status,
  Store,
  StoreController,
  Verb,
} from "@dev-dami/inbash";
import type { InbashRuntime } from "../src/index.ts";

const notUsed = (): never => {
  throw new Error("FakeRuntime: not used by this test");
};

const SEMANTICS: { readonly [K in Kind]: Caps<K> } = {
  machine: { start: "boot", pause: "halt-cpu", resume: "run-cpu", cancel: "shutdown" },
  process: { start: "spawn", pause: "SIGSTOP", resume: "SIGCONT", cancel: "SIGTERM-then-SIGKILL" },
  job: { start: "arm", pause: "disarm", resume: "rearm", cancel: "retire" },
  store: { start: "open", pause: "freeze-writes", resume: "thaw", cancel: "close" },
  request: { start: "dispatch", pause: "hold", resume: "release", cancel: "abort" },
};

type Patch<K extends Kind> = Partial<Omit<Snapshot<K>, "id" | "kind" | "rev" | "seq">>;

export class FakeController<K extends Kind> {
  readonly id: ControllerId<K>;
  readonly kind: K;
  readonly caps: Caps<K>;
  /** Verbs called, in order. */
  readonly calls: Verb[] = [];
  /** When true, the next verb rejects with `invalid-transition`, as if another tab got there first. */
  rejectNext = false;
  #snapshot: Snapshot<K>;
  readonly #listeners = new Set<Listener<Snapshot<K>>>();

  constructor(kind: K, detail: DetailOf[K], options: { readonly name?: string; readonly status?: Status; readonly caps?: Partial<Caps<K>> } = {}) {
    this.kind = kind;
    this.id = `${kind}:${options.name ?? "1"}`;
    this.caps = { ...SEMANTICS[kind], ...options.caps };
    this.#snapshot = {
      id: this.id,
      kind,
      status: options.status ?? "idle",
      rev: 1,
      seq: 0,
      since: 0,
      parent: null,
      label: this.id,
      command: null,
      error: null,
      detail,
    };
  }

  readonly start = (reason?: string): Promise<Snapshot<K>> => this.#verb("start", reason);
  readonly pause = (reason?: string): Promise<Snapshot<K>> => this.#verb("pause", reason);
  readonly resume = (reason?: string): Promise<Snapshot<K>> => this.#verb("resume", reason);
  readonly cancel = (reason?: string): Promise<Snapshot<K>> => this.#verb("cancel", reason);
  readonly inspect = (): Snapshot<K> => this.#snapshot;
  readonly observe = (listener: Listener<Snapshot<K>>): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  get listenerCount(): number {
    return this.#listeners.size;
  }

  /** A real change: new snapshot, rev + 1, listeners notified. */
  commit(patch: Patch<K>): void {
    this.#snapshot = { ...this.#snapshot, ...patch, rev: this.#snapshot.rev + 1 };
    this.#notify();
  }

  /** Listeners fire but nothing changed (rev stays). */
  notifyUnchanged(): void {
    this.#notify();
  }

  #notify(): void {
    for (const listener of [...this.#listeners]) listener(this.#snapshot);
  }

  #verb(verb: Verb, reason?: string): Promise<Snapshot<K>> {
    void reason;
    this.calls.push(verb);
    const rule = TRANSITIONS[verb];
    const raced = this.rejectNext;
    this.rejectNext = false;
    if (raced || !rule.from.includes(this.#snapshot.status)) {
      return Promise.reject(new ControllerError("invalid-transition", this.id, `${verb} from ${this.#snapshot.status}`));
    }
    this.commit({ status: rule.to });
    return Promise.resolve(this.#snapshot);
  }
}

/** Every kind supports every verb, so the class satisfies the contract per kind. */
export function fakeController<K extends Kind>(...args: ConstructorParameters<typeof FakeController<K>>): FakeController<K> & Controller<K> {
  // TS cannot resolve Controller's per-kind verb types for a generic K; every kind has every verb.
  return new FakeController<K>(...args) as FakeController<K> & Controller<K>;
}

export const processDetail: DetailOf["process"] = {
  pid: null,
  exitCode: null,
  signal: null,
  stdoutBytes: 0,
  stderrBytes: 0,
  startedAt: null,
  endedAt: null,
};

export const machineDetail: DetailOf["machine"] = {
  phase: "down",
  memoryBytes: 128 * 1024 * 1024,
  restoreMs: null,
  image: { id: "alpine", bytesFetched: 0, bytesTotal: null },
  bootMs: null,
  role: "leader",
};

export class FakeEvents implements EventStream {
  readonly log: RuntimeEvent[] = [];
  readonly #subscribers = new Set<{ readonly listener: (event: RuntimeEvent) => void; readonly filter: EventFilter | undefined }>();

  emit<T extends EventType>(source: ControllerId, type: T, data: EventMap[T]): void {
    const event = { seq: this.log.length + 1, at: this.log.length + 1, source, type, data } as RuntimeEvent;
    this.log.push(event);
    for (const sub of [...this.#subscribers]) if (pass(event, sub.filter)) sub.listener(event);
  }

  get subscriberCount(): number {
    return this.#subscribers.size;
  }

  readonly seq = (): number => this.log.length;
  readonly subscribe: EventStream["subscribe"] = (listener, options) => {
    for (const event of this.log) if (event.seq > (options?.since ?? this.log.length) && pass(event, options?.filter)) listener(event);
    const sub = { listener, filter: options?.filter };
    this.#subscribers.add(sub);
    return () => {
      this.#subscribers.delete(sub);
    };
  };
  readonly tail: EventStream["tail"] = (limit, filter) => this.log.filter((e) => pass(e, filter)).slice(-limit);
  readonly history: EventStream["history"] = notUsed;
}

function pass(event: RuntimeEvent, filter: EventFilter | undefined): boolean {
  if (!filter) return true;
  if (filter.types && !filter.types.includes(event.type)) return false;
  if (filter.source !== undefined) {
    const sources: readonly ControllerId[] = typeof filter.source === "string" ? [filter.source] : filter.source;
    if (!sources.includes(event.source)) return false;
  }
  if (filter.kind && !event.source.startsWith(`${filter.kind}:`)) return false;
  return true;
}

/** A store namespace: `disk` is the backing data, `peek` the read-through cache. */
export class FakeStore extends FakeController<"store"> implements Store {
  readonly namespace: string;
  readonly #disk = new Map<string, Entry>();
  readonly #cache = new Map<string, Entry | undefined>();
  readonly #watchers = new Map<string, Set<Listener<Entry | undefined>>>();
  /** Resolves pending `entry` reads; tests call it to finish loading. */
  readonly pending: (() => void)[] = [];

  constructor(namespace: string) {
    super("store", { namespace, keys: 0, bytes: 0, lastWriteAt: null }, { name: namespace, status: "running" });
    this.namespace = namespace;
  }

  seed(key: string, value: Json): void {
    this.#disk.set(key, { key, value, rev: 1, updatedAt: 0, expiresAt: null });
  }

  readonly peek = (key: string): Entry | undefined => this.#cache.get(key);
  readonly entry = (key: string): Promise<Entry | undefined> =>
    new Promise((resolve) => {
      this.pending.push(() => {
        this.#cache.set(key, this.#disk.get(key));
        resolve(this.#disk.get(key));
      });
    });
  readonly get = async (key: string): Promise<Json | undefined> => (await this.entry(key))?.value;
  readonly set = (key: string, value: Json, options?: SetOptions): Promise<Entry> => {
    void options;
    const next: Entry = { key, value, rev: (this.#disk.get(key)?.rev ?? 0) + 1, updatedAt: 0, expiresAt: null };
    this.#disk.set(key, next);
    this.#cache.set(key, next);
    for (const listener of [...(this.#watchers.get(key) ?? [])]) listener(next);
    return Promise.resolve(next);
  };
  readonly delete: Store["delete"] = notUsed;
  readonly list: Store["list"] = notUsed;
  readonly clear: Store["clear"] = notUsed;
  readonly watch = (key: string, listener: Listener<Entry | undefined>): (() => void) => {
    const set = this.#watchers.get(key) ?? new Set();
    set.add(listener);
    this.#watchers.set(key, set);
    return () => {
      set.delete(listener);
    };
  };
}

export class FakeRuntime implements InbashRuntime {
  readonly role: "leader" = "leader";
  readonly machine: FakeController<"machine"> & Controller<"machine"> = fakeController("machine", machineDetail, { name: "main" });
  readonly events: FakeEvents = new FakeEvents();
  readonly state: RuntimeState = {
    get: notUsed,
    list: notUsed,
    children: notUsed,
    getSnapshot: (): RuntimeSnapshot => ({ seq: 0, controllers: new Map() }),
    subscribe: () => () => {},
    events: this.events,
  };
  readonly stores: Map<string, FakeStore> = new Map();
  readonly store: StoreController = Object.assign(
    (namespace: string): Store => {
      const store = this.stores.get(namespace) ?? new FakeStore(namespace);
      this.stores.set(namespace, store);
      return store;
    },
    { list: notUsed, estimate: notUsed },
  );
  /** Callable now; carries get/list/observe so it also fits the `runtime.exec` namespace shape. */
  readonly exec: InbashRuntime["exec"] = Object.assign(notUsed, { get: notUsed, list: notUsed, observe: notUsed });
  readonly cron: InbashRuntime["cron"] = { register: notUsed, get: notUsed, list: notUsed, remove: notUsed, export: notUsed, observe: notUsed, report: notUsed };
  readonly net: InbashRuntime["net"] = { fetch: notUsed, policy: notUsed, setPolicy: notUsed, list: notUsed, observe: notUsed };
  readonly dispatch: InbashRuntime["dispatch"] = notUsed;
  readonly dispatchEnvelope: InbashRuntime["dispatchEnvelope"] = notUsed;
  readonly persist: InbashRuntime["persist"] = notUsed;
  readonly fs: InbashRuntime["fs"] = { readFile: notUsed as InbashRuntime["fs"]["readFile"], writeFile: notUsed, list: notUsed, stat: notUsed, mkdir: notUsed, rm: notUsed, rename: notUsed, watch: notUsed };
  shutdowns: number = 0;
  /** Set to a promise to make `shutdown` slow; it resolves (or rejects) when that does. */
  shutdownGate: Promise<void> | undefined = undefined;
  readonly shutdown = (): Promise<void> => {
    this.shutdowns += 1;
    return this.shutdownGate ?? Promise.resolve();
  };
}
