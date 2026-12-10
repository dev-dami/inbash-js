/**
 * boot: one Runtime per origin+scope. The machine is a Controller<"machine">
 * (boot / halt-cpu / run-cpu / shutdown), so boot progress is observable like
 * any other piece.
 *
 *   const runtime = await Inbash.boot({ storage: "persistent", memory: 128 * 1024 * 1024 });
 *
 * Multi-tab: the first tab to win the Web Lock `inbash:<scope>:leader` owns the
 * VM, the SQLite worker and the cron scheduler. Other tabs are followers: same
 * Runtime API, every call is posted as an OpEnvelope over BroadcastChannel
 * `inbash:<scope>`, and the leader's event stream is relayed back in seq order.
 * When the leader tab closes, a follower wins the lock and boots (snapshot
 * restore, ~330 ms + SQLite open), then runs cron recovery. In-flight follower
 * controllers fail with ControllerError("leader-lost").
 */
import { ControllerError, isTerminal, serializeError, type Controller, type ControllerId } from "../core/controller.ts";
import { defaultOnError, matches, type EventStream, type RuntimeEvent } from "../core/events.ts";
import { createDispatch, envelope, type Dispatch, type Json, type Op, type OpHandlers, type OpName, type OpResult, type RequestSpec } from "../core/ops.ts";
import { createState, type RuntimeState } from "../core/state.ts";
import type { Guest, GuestRpc, GuestRpcResult } from "../kernel/guest.ts";
import { v86Driver, type GuestNetwork, type KernelDriverFactory } from "../kernel/driver.ts";
import type { ImageSource } from "../rootfs/image.ts";
import { loadImage } from "./image-node.ts";
import { createCron } from "./cron/controller.ts";
import { createMemoryDb, type Db } from "./db/index.ts";
import { openWorkerDb } from "./db/opfs.ts";
import { createExecRuntime, type ExecRpcRouter } from "./exec/index.ts";
import { MachineController } from "./machine/controller.ts";
import { createGuestGate } from "./machine/gate.ts";
import { createNet } from "./net/index.ts";
import { createStoreRuntime, isStoreRpc } from "./store/index.ts";
import { snapshotStore, type SnapshotMode } from "../rootfs/snapshot.ts";
import type { CronController } from "./cron.ts";
import type { NetController, NetPolicy } from "./network.ts";
import type { ExecController } from "./process.ts";
import type { StoreController } from "./storage.ts";

export interface BootOptions {
  /**
   * "persistent": SQLite on OPFS + session snapshots (guest filesystem survives reloads).
   * "memory": nothing outlives the tab. Node is always "memory" in v1.
   * Default "persistent" in browsers.
   */
  readonly storage?: "persistent" | "memory";
  /**
   * Browsers: URL of sqlite-wasm's `sqlite3.wasm` (`@sqlite.org/sqlite-wasm/sqlite3.wasm`).
   * Default: `sqlite3.wasm` next to `db.worker.js` (shipped in dist/; Vite, webpack and
   * Turbopack emit it as an asset). Pass it when the app serves the file elsewhere.
   * Relative URLs resolve against the page. Ignored in Node.
   */
  readonly sqliteWasmUrl?: string;
  /** Guest RAM in bytes. Default 128 MiB. Must exceed 64 MiB + initrd (~75 MiB minimum for the default image). */
  readonly memory?: number;
  /** Default: the pinned release manifest for this package version. */
  readonly image?: ImageSource;
  /** Default "session" when storage is persistent, else "golden". */
  readonly snapshot?: SnapshotMode;
  readonly net?: NetPolicy & { readonly guestNetwork?: GuestNetwork };
  /** Isolates OPFS directory, lock and channel names. Default "default". */
  readonly scope?: string;
  /** "leader": Web Locks election (default in browsers). "solo": no election (Node, tests). */
  readonly tabs?: "leader" | "solo";
  /** What a hidden tab does. "run" (default) keeps cron going, throttled by the browser. "halt" stops the CPU. */
  readonly whenHidden?: "run" | "halt";
  readonly events?: { readonly retain?: number; readonly persist?: number };
  /** Inject a driver (default v86Driver()) or a whole Guest (tests: TestGuest). */
  readonly kernel?: KernelDriverFactory | { readonly guest: Guest };
  readonly signal?: AbortSignal;
  /** @internal Use this Db instead of opening one (Node tests: two boots share one Db). The runtime never closes it. */
  readonly db?: Db;
}

export interface Runtime {
  readonly role: "leader" | "follower";
  /** The boot controller. */
  readonly machine: Controller<"machine">;
  readonly state: RuntimeState;
  readonly events: EventStream;

  /** Call it to run a command (`runtime.exec("ls")`); `.get/.list/.observe` see every Process. */
  readonly exec: ExecController;
  readonly cron: CronController;
  readonly store: StoreController;
  readonly net: NetController;

  /** The funnel every method above goes through. */
  readonly dispatch: (op: Op) => Promise<OpResult>;
  /** Ask for persistent storage (navigator.storage.persist) and report quota. */
  readonly persist: () => Promise<{ readonly persisted: boolean; readonly usage: number; readonly quota: number }>;
  /** machine.cancel() plus closing SQLite and channels. */
  readonly shutdown: () => Promise<void>;
}


const DEFAULT_MEMORY = 128 * 1024 * 1024;
/** Image download progress is committed at most once per this many bytes (and at the end). */
const PROGRESS_STEP = 1024 * 1024;

const isNode = (): boolean =>
  typeof (globalThis as { process?: { versions?: { node?: unknown } } }).process?.versions?.node === "string";

/** The machine controller plus image download progress in `detail.image` while `fetching-image`. */
class Machine extends MachineController {
  #reported = -1;
  readonly imageProgress = (fetched: number, total: number): void => {
    const detail = this.inspect().detail;
    if (detail.phase !== "fetching-image") return;
    if (fetched !== total && fetched !== 0 && fetched - this.#reported < PROGRESS_STEP) return;
    this.#reported = fetched;
    this.update({ detail: { ...detail, image: { ...detail.image, bytesFetched: fetched, bytesTotal: total } } }, [
      { type: "machine.phase", data: { phase: "fetching-image", detail: `${fetched}/${total} bytes` } },
    ]);
  };

  /** The emulator died on its own (driver `onDown`): failed, code machine-down. Returns false if already terminal. */
  crashed(error: Error): boolean {
    const cause = new ControllerError("machine-down", this.id, `the machine is down: ${error.message}`);
    return (
      this.finish("failed", serializeError(cause), { detail: { ...this.inspect().detail, phase: "down" } }, [
        { type: "machine.phase", data: { phase: "down", detail: error.message } },
      ]) !== null
    );
  }
}
/** Events kept in the SQLite `events` table when `events.persist` is unset. */
const DEFAULT_PERSIST = 10_000;
const METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);

type MutableHandlers = { -readonly [N in OpName]: OpHandlers[N] };

/**
 * Create without booting: the machine controller is `idle`; call `runtime.machine.start()`.
 *
 * create() takes no lock, opens no storage (no OPFS, no SQLite, no db worker)
 * and starts no driver: a previous runtime for the same scope may still be
 * shutting down. All of that happens in `machine.start()`. Store, cron and
 * history calls made before start wait for it.
 */
export function create(options: BootOptions = {}): Runtime {
  const onError = defaultOnError;
  const persistKeep = options.events?.persist ?? DEFAULT_PERSIST;
  const tabId = crypto.randomUUID();
  const role = "leader" as const;

  // Db: opened by machine.start() (prepare); until then every call waits.
  let opened: Promise<Db> | null = null;
  let resolveDb!: (db: Db) => void;
  let rejectDb!: (error: unknown) => void;
  const dbReady = new Promise<Db>((resolve, reject) => ((resolveDb = resolve), (rejectDb = reject)));
  dbReady.catch(() => {});
  // Node is always "memory" in v1; browsers default to "persistent" (SQLite on OPFS in a worker).
  const storage = isNode() ? "memory" : (options.storage ?? "persistent");
  const scope = options.scope ?? "default";
  // Sink batches carry the epoch they were queued in. Rebase re-stamps the pre-open events
  // (create-time registrations) and sinks them again under new seqs, so the batches queued
  // before it are stale: bump the epoch first and drop them.
  let epoch = 0;
  const openDb = (): Promise<Db> => {
    if (opened === null) {
      // An injected db (snapshot boot) wins. Otherwise browsers run SQLite only in the db
      // worker (both storages), so sqlite-wasm never enters the main bundle; Node opens
      // in-process, sqlite-wasm reached via opaqueImport.
      const wasm = options.sqliteWasmUrl === undefined ? {} : { wasmUrl: new URL(options.sqliteWasmUrl, (globalThis as { location?: { href: string } }).location?.href).href };
      const open =
        options.db !== undefined
          ? Promise.resolve(options.db)
          : isNode()
            ? createMemoryDb()
            : openWorkerDb(
                storage === "persistent" ? { directory: scope === "default" ? ".inbash" : `.inbash-${scope}`, ...wasm } : { memory: true, ...wasm },
                scope,
              );
      // One seq space across sessions: continue above the highest persisted seq, so
      // `history` returns this session's events after the previous sessions' ones.
      opened = open.then(async (d) => {
        const max = await d.eventMaxSeq();
        if (max > 0) {
          epoch++;
          state.rebase(max);
        }
        return d;
      });
      opened.then(resolveDb, rejectDb);
    }
    return opened;
  };
  const db = new Proxy({} as Db, {
    get: (_target, key) =>
      typeof key !== "string" || key === "then"
        ? undefined
        : async (...args: unknown[]) => {
            const real = (await dbReady) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
            return real[key]!(...args);
          },
  });

  // Committed events are mirrored to the db in order, then pruned to `persistKeep`.
  let persisted: Promise<void> = Promise.resolve();
  /** Wait until every batch queued so far is in the db, including batches queued while waiting. */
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
        if (!(await dbReady.then(() => true, () => false))) return;
        if (queuedIn !== epoch) return;
        await db.eventAppend(events);
        if (last.seq > persistKeep) await db.eventPrune(last.seq - persistKeep);
      })
      .catch(onError);
  };
  const state = createState({ ...(options.events?.retain === undefined ? {} : { retain: options.events.retain }), sink, onError });

  // Pieces are late-bound into the machine and the handlers: the machine is the dispatch source, so it comes first.
  const gate = createGuestGate();
  const late: {
    machineUp: () => void;
    machineDown: (m?: string) => void;
    open: (o?: { readonly restored?: boolean }) => Promise<void>;
    wake: () => void;
    close: () => void;
  } = {
    machineUp: () => exec.machineUp(),
    machineDown: (m) => exec.machineDown(m),
    open: (o) => cron.open(o),
    wake: () => cron.wake(),
    close: () => cron.close(),
  };
  const { guestNetwork, ...policy } = options.net ?? { allow: [] };
  // Session snapshots keep the guest filesystem across reloads; golden ones only skip the cold boot.
  const snapshotMode: SnapshotMode = options.snapshot ?? (storage === "persistent" ? "session" : "golden");
  const hasOpfs = typeof (globalThis as { navigator?: { storage?: { getDirectory?: unknown } } }).navigator?.storage?.getDirectory === "function";
  const snapshots =
    snapshotMode === "off"
      ? undefined
      : { store: snapshotStore({ scope, backend: isNode() ? "fs" : hasOpfs ? "opfs" : "memory" }), mode: snapshotMode };
  const machine: Machine = new Machine({
    state,
    memoryBytes: options.memory ?? DEFAULT_MEMORY,
    role,
    network: guestNetwork ?? { mode: "gateway" },
    gate,
    kernel: watchKernel(options.kernel ?? v86Driver()),
    image: (signal) => loadImage(options.image, { signal, onProgress: machine.imageProgress }),
    prepare: async () => {
      await openDb();
    },
    exec: { machineUp: late.machineUp, machineDown: late.machineDown },
    cron: { open: late.open, wake: late.wake, close: late.close },
    ...(snapshots === undefined ? {} : { snapshots }),
    onError,
  });

  // A driver that dies after boot (v86 worker crash): settle live processes machine-down,
  // stop cron, kill the gate (later spawns reject machine-down) and fail the machine.
  function watchKernel(kernel: KernelDriverFactory | { readonly guest: Guest }): KernelDriverFactory | { readonly guest: Guest } {
    if (typeof kernel !== "function") return kernel;
    return async () => {
      const driver = await kernel();
      driver.onDown?.((error) => {
        // A snapshot that kills the emulator fails its restore; start tries the next on a fresh driver.
        if (isTerminal(machine.inspect().status) || machine.inspect().detail.phase === "restoring") return;
        exec.machineDown(`the machine is down: ${error.message}`);
        cron.close();
        gate.close("shutdown");
        gate.kill();
        machine.crashed(error);
      });
      return driver;
    };
  }

  const notWired = (): never => {
    throw new Error("runtime handlers are not wired yet");
  };
  const handlers: MutableHandlers = {
    exec: notWired,
    "cron.register": notWired,
    "cron.run": notWired,
    "store.set": notWired,
    "store.delete": notWired,
    "store.clear": notWired,
    "net.fetch": notWired,
    control: notWired,
  };
  // Handlers are looked up at call time, so filling them below is enough.
  const dispatchEnv: Dispatch = createDispatch(state, "machine:main", handlers);

  const rpc: ExecRpcRouter = (processId, request) => guestRpc(processId, request);
  const exec = createExecRuntime({ state, guest: gate, dispatch: dispatchEnv, rpc });
  const store = createStoreRuntime({ state, db, dispatch: dispatchEnv, source: "machine:main" });
  const net = createNet({ state, dispatch: dispatchEnv, kv: db, policy, onError });
  const cron = createCron({ state, db, exec: exec.exec, tabId, dispatch: dispatchEnv, onError, net, source: "machine:main" });

  const guestRpc = async (processId: ControllerId<"process"> | null, request: GuestRpc): Promise<GuestRpcResult> => {
    if (isStoreRpc(request)) return store.guestRpc({ n: 0, from: processId, rpc: request });
    const method = request.method.toUpperCase();
    if (!METHODS.has(method)) return { ok: false, code: "bad-request", message: `unsupported method ${request.method}` };
    const spec: RequestSpec = {
      url: request.url,
      method: method as NonNullable<RequestSpec["method"]>,
      headers: request.headers,
      ...(request.body === undefined ? {} : { body: request.body }),
    };
    const res = await net.submit(spec, `guest:${processId ?? "unknown"}`);
    const value: Json = { status: res.status, headers: res.headers.map(([k, v]) => [k, v]), body: res.body };
    return { ok: true, value };
  };

  Object.assign(handlers, exec.handlers, store.handlers, cron.handlers, {
    "net.fetch": net.handle,
    control: async (op: Extract<Op, { readonly op: "control" }>): Promise<ControllerId> => {
      if (op.target.startsWith("job:")) return cron.control(op);
      const target = state.get(op.target);
      if (target === undefined) throw new ControllerError("not-found", op.target, `no controller ${op.target}`);
      await (target[op.verb] as (reason?: string) => Promise<unknown>)(op.reason);
      return op.target;
    },
  } satisfies Partial<MutableHandlers>);

  const events: EventStream = {
    seq: () => state.events.seq(),
    subscribe: (listener, opts) => state.events.subscribe(listener, opts),
    tail: (limit, filter) => state.events.tail(limit, filter),
    history: async ({ after = 0, limit, filter }) => {
      if (opened === null) return state.events.history({ after, limit, ...(filter === undefined ? {} : { filter }) });
      await drained();
      const rows = await db.eventRange({ after, limit: filter === undefined ? limit : limit * 4, ...(filter?.types === undefined ? {} : { types: filter.types }) });
      return (filter === undefined ? rows : rows.filter((e) => matches(e, filter))).slice(0, limit);
    },
  };

  let closing: Promise<void> | null = null;
  const shutdown = (): Promise<void> =>
    (closing ??= (async () => {
      if (!isTerminal(machine.inspect().status)) await machine.cancel("shutdown").catch(onError);
      cron.close();
      store.dispose();
      exec.dispose();
      if (opened !== null) {
        // Hand over only after the last batch: the next boot starts above eventMaxSeq.
        await drained();
        // An injected db belongs to the caller.
        if (options.db === undefined) await (await opened).close().catch(onError);
      }
    })());

  return {
    role,
    machine,
    state,
    events,
    exec: exec.exec,
    cron: cron.controller,
    store: store.store,
    net,
    dispatch: (op) => dispatchEnv(envelope(op, "local")),
    persist,
    shutdown,
  };
}

/** create() + machine.start(); resolves when the guest agent has answered. */
export async function boot(options: BootOptions = {}): Promise<Runtime> {
  options.signal?.throwIfAborted();
  const runtime = create(options);
  try {
    await runtime.machine.start();
  } catch (error) {
    await runtime.shutdown();
    throw error;
  }
  return runtime;
}

async function persist(): Promise<{ readonly persisted: boolean; readonly usage: number; readonly quota: number }> {
  const storage = (globalThis as { navigator?: { storage?: StorageManager } }).navigator?.storage;
  if (storage?.persist === undefined || storage.estimate === undefined) return { persisted: false, usage: 0, quota: 0 };
  const persisted = await storage.persist();
  const { usage = 0, quota = 0 } = await storage.estimate();
  return { persisted, usage, quota };
}
