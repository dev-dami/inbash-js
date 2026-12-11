/**
 * boot: one Runtime per origin+scope. The machine is a Controller<"machine">
 * (boot / halt-cpu / run-cpu / shutdown), so boot progress is observable like
 * any other piece.
 *
 *   const runtime = await Inbash.boot({ storage: "persistent", memory: 128 * 1024 * 1024 });
 *
 * This file is the composition root only: it wires the pieces built in ./assemble
 * (db, events, dispatch, guest-rpc, machine + image + snapshots, lifecycle) and the
 * runtimes (exec, store, net, cron). Logic belongs in those modules, not here.
 */
import { defaultOnError } from "../core/events.ts";
import { envelope } from "../core/ops.ts";
import { lazyProcessCaps } from "../kernel/adapter.ts";
import { isNode } from "./image-node.ts";
import { createCron } from "./cron/controller.ts";
import { createExecRuntime } from "./exec/index.ts";
import { createGuestGate } from "./machine/gate.ts";
import { createNet } from "./net/index.ts";
import { createStoreRuntime } from "./store/index.ts";
import { createLazyDb } from "./assemble/db.ts";
import { createDispatchTable } from "./assemble/dispatch.ts";
import { createEventLog } from "./assemble/events.ts";
import { createGuestRpc } from "./assemble/guest-rpc.ts";
import { createFsRuntime } from "./assemble/fs.ts";
import { createLifecycle } from "./assemble/lifecycle.ts";
import { createMachine } from "./assemble/machine.ts";
import { createSnapshots } from "./assemble/snapshots.ts";
import type { BootOptions, Runtime } from "./assemble/types.ts";
import { createTabbed } from "./tabs/index.ts";
import type { Db } from "./db/index.ts";

export type { BootOptions, Runtime } from "./assemble/types.ts";

const DEFAULT_MEMORY = 128 * 1024 * 1024;

/**
 * Create without booting: the machine controller is `idle`; call `runtime.machine.start()`.
 *
 * create() takes no lock, opens no storage (no OPFS, no SQLite, no db worker)
 * and starts no driver: a previous runtime for the same scope may still be
 * shutting down. All of that happens in `machine.start()`. Store, cron and
 * history calls made before start wait for it.
 */
export function create(options: BootOptions = {}): Runtime {
  return options.tabs === "leader" ? createTabbed(options, createLeader) : createLeader(options);
}

function createLeader(options: BootOptions): Runtime {
  const onError = defaultOnError;
  const tabId = crypto.randomUUID();
  const role = "leader" as const;
  const source = "machine:main" as const;
  const node = isNode();
  // Node is always "memory" in v1; browsers default to "persistent" (SQLite on OPFS in a worker).
  const storage = node ? "memory" : (options.storage ?? "persistent");
  const scope = options.scope ?? "default";

  // One seq space across sessions: once the db is open, continue above the highest persisted seq.
  const afterOpen = async (d: Db): Promise<void> => log.rebase(Math.max(await d.eventMaxSeq(), options.seqFloor ?? 0));
  const lazy = createLazyDb({ injected: options.db, node, storage, scope, sqliteWasmUrl: options.sqliteWasmUrl, afterOpen });
  const log = createEventLog({ db: lazy, retain: options.events?.retain, persist: options.events?.persist, onError });
  const { state } = log;

  // The machine is the dispatch source, so it comes first; the pieces are late-bound into it.
  // Late-bound: the gate and each new process read the running kernel's capabilities.
  const fsRuntime = createFsRuntime({ gate: createGuestGate({ caps: () => machine.capabilities() }), state, source });
  const gate = fsRuntime.gate;
  const { guestNetwork, ...policy } = options.net ?? { allow: [] };
  const snapshots = createSnapshots({ mode: options.snapshot, storage, scope, node });
  const machine = createMachine({
    state,
    memoryBytes: options.memory ?? DEFAULT_MEMORY,
    role,
    network: guestNetwork ?? { mode: "gateway" },
    gate,
    kernel: options.kernel,
    image: options.image,
    prepare: async () => void (await lazy.open()),
    exec: {
      machineUp: () => exec.machineUp(),
      machineDown: (m) => exec.machineDown(m),
      setPool: (n) => exec.setPool(n),
      pool: () => exec.pool(),
      onPool: (l) => exec.onPool(l),
    },
    cron: { open: (o) => cron.open(o), wake: () => cron.wake(), close: () => cron.close() },
    ...(snapshots === undefined ? {} : { snapshots }),
    ...(options.restoreTimeoutMs === undefined ? {} : { restoreHandshakeMs: options.restoreTimeoutMs }),
    onError,
    onCrash: (error) => lifecycle.crashed(error),
  });

  const table = createDispatchTable(state, source);
  const { dispatch } = table;
  const db = lazy.db;
  const exec = createExecRuntime({
    state,
    guest: gate,
    dispatch,
    rpc: (processId, request, caller) => guestRpc(processId, request, caller),
    caps: () => lazyProcessCaps(() => machine.capabilities()),
  });
  const store = createStoreRuntime({ state, db, dispatch, source });
  const net = createNet({ state, dispatch, kv: db, policy, onError });
  const cron = createCron({ state, db, exec: exec.exec, tabId, dispatch, onError, net, source });
  const guestRpc = createGuestRpc({ store, net, state, source, rate: options.guestRpcRate });
  table.wire({ exec, store, cron, net });

  const lifecycle = createLifecycle({ machine, gate, exec, cron, store, db: lazy, drained: log.drained, onError });

  return {
    role,
    machine,
    state,
    events: log.events,
    exec: exec.exec,
    cron: cron.controller,
    store: store.store,
    net,
    fs: fsRuntime.fs,
    dispatch: (op) => dispatch(envelope(op, "local")),
    dispatchEnvelope: dispatch,
    persist: lifecycle.persist,
    shutdown: lifecycle.shutdown,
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
