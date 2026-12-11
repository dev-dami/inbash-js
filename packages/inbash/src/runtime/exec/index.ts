/**
 * The exec runtime: builds `runtime.exec` (callable + namespace), the `exec`
 * op handler, and the guest RPC router. See ../process.ts for the public contract.
 *
 *   exec(cmd, opts)  toCommand, build the ProcessController synchronously (so the
 *                    caller gets a Process at once), park it under the envelope id,
 *                    then dispatch({op:"exec", spec}). A rejected dispatch fails it.
 *   handler          adopts the parked controller for that envelope id, or builds a
 *                    new one (replay, follower tab, cron), and starts it.
 *
 * Replay: createDispatch dedupes by envelope id (last 1000), so re-dispatching a
 * seen envelope returns the first dispatch's promise and never re-enters the
 * handler (no second spawn). Only an id older than that window replays and builds
 * a fresh controller. The `pending` entry is deleted when the dispatch promise
 * settles (resolve or reject), so a handler that is never called leaks nothing.
 *
 * Registry: at most the 200 most recent terminal processes are kept (list/get/
 * observe are bounded); live ones are never pruned.
 *
 * One runtime per guest: guest.onRpc is single-handler, so a second runtime on
 * the same guest would replace this one's RPC router. exec() before the machine
 * is ready is the boot card's concern (the Runtime queues it); after
 * machineDown() exec() returns a Process that is already failed "machine-down"
 * until machineUp().
 *
 * `start: false` is local-only: it is not part of ExecSpec, so a replayed or
 * forwarded exec op always starts.
 *
 * Trust (ARCHITECTURE.md §11): a spec without `trust` spawns as "agent" (pool uid).
 * The spawn table maps each live process's guest id to {processId, trust, grants};
 * an entry is added when the controller is built and removed when it settles. Every
 * guest RPC reaches the router with a caller from that table: an RPCA call (stamped
 * `run` id, from an agent run's root relay) takes the run's entry, and an unknown run
 * is an agent with no grants; a root-queue call (no `run`) can only come from a root
 * process, so it is "app". The frame's `from` never decides trust.
 *
 * `reap()` settles every live process as failed (signal KILL, code
 * "machine-down") and REAPs the guest; exec() works again once the REAP is
 * acknowledged (exec() while it is in flight fails "machine-down"). `machineDown()` only settles them, for
 * when the guest is gone or restored and no EXIT will ever arrive.
 */
import { toCommand } from "../../core/command.ts";
import type { CommandInput } from "../../core/command.ts";
import { ControllerError, isTerminal, serializeError } from "../../core/controller.ts";
import type { Caps, ControllerId, Listener, PoolInfo, Snapshot, Unsubscribe } from "../../core/controller.ts";
import { DEFAULT_TRUST, envelope, isGrants } from "../../core/ops.ts";
import type { Dispatch, ExecSpec, Grants, OpHandlers, Trust } from "../../core/ops.ts";
import type { StateWriter } from "../../core/state.ts";
import type { Guest, GuestRpc, GuestRpcCall, GuestRpcResult } from "../../kernel/guest.ts";
import type { ExecController, ExecOptions, Process } from "../process.ts";
import { ProcessController } from "./process.ts";
import { DEFAULT_POOL_SIZE, UidPool } from "./pool.ts";

export { ProcessController, PROCESS_CAPS, DEFAULT_GRACE_MS, DEFAULT_MAX_BUFFER } from "./process.ts";
export type { ProcessInit, ProcessDeps } from "./process.ts";
export { UidPool, PoolWaitError, DEFAULT_POOL_SIZE, DEFAULT_QUEUE_TIMEOUT_MS } from "./pool.ts";

/**
 * Who made a guest RPC, from the host spawn table (never from the frame). `grants` is
 * `{}` for app callers and for agents granted nothing. The same object is passed for
 * every call of one run, so per-run state (rate buckets) can key on it.
 */
export interface RpcCaller {
  readonly processId: ControllerId<"process"> | null;
  readonly trust: Trust;
  readonly grants: Grants;
}

/** Handles one guest CLI call. `processId` is the calling process, or null. Throw to answer `ok: false`. */
export type ExecRpcRouter = (processId: ControllerId<"process"> | null, request: GuestRpc, caller: RpcCaller) => Promise<GuestRpcResult>;

const NO_GRANTS: Grants = Object.freeze({});

export interface ExecRuntimeOptions {
  readonly state: StateWriter;
  readonly guest: Guest;
  /** The runtime funnel; exec() dispatches through it, and it calls `handlers.exec`. */
  readonly dispatch: Dispatch;
  readonly now?: () => number;
  /** Router for guest RPC frames. Without one every call answers `no-handler`. */
  readonly rpc?: ExecRpcRouter;
  /** Guest process id generator. Default 16 chars of `[a-z0-9]`. */
  readonly id?: () => string;
  /** Caps for each new process, read at exec() time (the kernel's `processCaps`). Default PROCESS_CAPS. */
  readonly caps?: () => Caps<"process">;
  /** The agent-trust uid pool (§11). `size` default 16 until the machine reads the image's; `retryMs` is the first retry wait after a guest "no free user". */
  readonly pool?: { readonly size?: number; readonly retryMs?: number };
}

export interface ExecRuntime {
  readonly exec: ExecController;
  readonly handlers: Pick<OpHandlers, "exec">;
  /** Settle every live process (failed, KILL, machine-down), then REAP the guest. */
  readonly reap: () => Promise<void>;
  /** Settle every live process (failed, KILL, machine-down) without talking to the guest. */
  readonly machineDown: (message?: string) => void;
  /** The machine is back (restore finished): exec() works again. */
  readonly machineUp: () => void;
  /** Resize the agent-trust uid pool (the machine calls it with the image's `uidPool`). Waiters are woken if it grew. */
  readonly setPool: (size: number) => PoolInfo;
  /** The pool right now. */
  readonly pool: () => PoolInfo;
  /** Called when the pool's size or the guest's quarantined count changes. */
  readonly onPool: (listener: (info: PoolInfo) => void) => Unsubscribe;
  /** Detach the RPC router. */
  readonly dispose: () => void;
}

/** Terminal processes kept in the registry. */
export const MAX_TERMINAL_PROCESSES = 200;

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** 16 chars of `[a-z0-9]` from crypto.getRandomValues. */
export function guestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let out = "";
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return out;
}

export function createExecRuntime(options: ExecRuntimeOptions): ExecRuntime {
  const { state, guest, dispatch } = options;
  const now = options.now ?? Date.now;
  const nextId = options.id ?? guestId;
  const processes = new Map<ControllerId<"process">, ProcessController>();
  const pool = new UidPool(options.pool?.size ?? DEFAULT_POOL_SIZE);
  /** The host spawn table: guest id -> caller, for every process not yet settled. */
  const spawns = new Map<string, RpcCaller>();
  /** Controllers built by exec() whose envelope has not reached the handler yet. */
  const pending = new Map<string, { readonly proc: ProcessController; readonly start: boolean }>();

  let down = false;
  /** True while a REAP is in flight: a RUN sent now would be killed by it. Unlike `down`, it clears when REAP is answered. */
  let reaping = false;

  /** Drop the oldest terminal processes beyond MAX_TERMINAL_PROCESSES. */
  const prune = (): void => {
    let terminal = 0;
    for (const p of processes.values()) if (isTerminal(p.inspect().status)) terminal++;
    for (const [id, p] of processes) {
      if (terminal <= MAX_TERMINAL_PROCESSES) break;
      if (isTerminal(p.inspect().status)) {
        processes.delete(id);
        terminal--;
      }
    }
  };

  const build = (spec: ExecSpec): ProcessController => {
    const trust = spec.trust ?? DEFAULT_TRUST;
    const grants = trust === "agent" && spec.grants !== undefined ? freezeGrants(spec.grants) : NO_GRANTS;
    const proc = new ProcessController(
      { state, guest, now, pool, ...(options.pool?.retryMs === undefined ? {} : { retryMs: options.pool.retryMs }), ...(options.caps === undefined ? {} : { caps: options.caps() }) },
      {
        guestId: nextId(),
        command: spec.command,
        trust,
        parent: spec.parent ?? null,
        ...(spec.label !== undefined && { label: spec.label }),
        ...(spec.reject !== undefined && { reject: spec.reject }),
        ...(spec.maxBuffer !== undefined && { maxBuffer: spec.maxBuffer }),
        ...(spec.graceMs !== undefined && { graceMs: spec.graceMs }),
        ...(spec.timeoutMs !== undefined && { timeoutMs: spec.timeoutMs }),
        ...(spec.queueTimeoutMs !== undefined && { queueTimeoutMs: spec.queueTimeoutMs }),
      },
    );
    prune();
    processes.set(proc.id, proc);
    const entry: RpcCaller = { processId: proc.id, trust, grants };
    spawns.set(proc.guestId, entry);
    const leave = (): void => {
      if (spawns.get(proc.guestId) === entry) spawns.delete(proc.guestId);
    };
    proc.then(leave, leave);
    return proc;
  };

  /** The caller of one guest RPC: the run's spawn entry (RPCA), an ungranted agent (unknown run), or app (root queue). */
  const callerOf = (call: GuestRpcCall): RpcCaller => {
    const run = call.run ?? null;
    if (run !== null) return spawns.get(run) ?? { processId: `process:${run}`, trust: "agent", grants: NO_GRANTS };
    return { processId: call.from === null ? null : `process:${call.from}`, trust: "app", grants: NO_GRANTS };
  };

  const run = (command: CommandInput, opts: ExecOptions = {}): Process => {
    const { start = true, ...rest } = opts;
    const spec: ExecSpec = { ...stripUndefined(rest), command: toCommand(command) };
    const proc = build(spec);
    if (down || reaping) {
      proc.fail(new ControllerError("machine-down", proc.id, "the machine is down"));
      return proc;
    }
    const env = envelope({ op: "exec", spec }, "local", now());
    pending.set(env.id, { proc, start });
    dispatch(env).then(
      () => pending.delete(env.id),
      (error: unknown) => {
        pending.delete(env.id);
        proc.fail(error);
      },
    );
    return proc;
  };

  const exec: Pick<OpHandlers, "exec">["exec"] = (op, env) => {
    const parked = pending.get(env.id);
    pending.delete(env.id);
    const proc = parked?.proc ?? build(op.spec);
    if (parked?.start ?? true) proc.start().catch(() => {});
    return proc.id;
  };

  const observe = (listener: Listener<readonly Snapshot<"process">[]>): Unsubscribe => {
    let last: readonly Snapshot<"process">[] = [];
    // Read snapshots from the committed RuntimeSnapshot: a controller's own inspect() updates after commit returns.
    return state.subscribe((snap) => {
      prune();
    const next = [...processes.keys()].flatMap((id) => (snap.controllers.get(id) as Snapshot<"process"> | undefined) ?? []);
      if (next.length === last.length && next.every((s, i) => s === last[i])) return;
      last = next;
      listener(next);
    });
  };

  const controller: ExecController = Object.assign(run, {
    get: (id: ControllerId<"process">): Process | undefined => processes.get(id),
    list: (): readonly Process[] => {
      prune();
      return [...processes.values()];
    },
    observe,
  });

  const offRpc = guest.onRpc(async (call): Promise<GuestRpcResult> => {
    if (options.rpc === undefined) return { ok: false, code: "no-handler", message: "no guest RPC router is attached" };
    try {
      const caller = callerOf(call);
      return await options.rpc(caller.processId, call.rpc, caller);
    } catch (error) {
      const { code, message } = serializeError(error);
      return { ok: false, code, message };
    }
  });

  // down() is a no-op once a process settled; a cancelled process still waiting for its EXIT settles here too.
  const all = (): ProcessController[] => [...processes.values()];

  return {
    exec: controller,
    handlers: { exec },
    setPool: (size) => pool.setSize(size),
    pool: () => pool.info(),
    onPool: (listener) => pool.onChange(listener),
    async reap() {
      // The guest stays up: only exec() calls made while REAP is in flight fail machine-down.
      reaping = true;
      for (const p of all()) p.down("the guest was reaped");
      pool.clearQuarantine();
      try {
        await guest.reap();
      } finally {
        reaping = false;
      }
    },
    machineDown(message) {
      down = true;
      for (const p of all()) p.down(message);
    },
    machineUp() {
      down = false;
      pool.clearQuarantine();
    },
    dispose() {
      offRpc();
    },
  };
}

function stripUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/** A deep, frozen copy: the caller mutating its object after exec() cannot widen a live run. */
function freezeGrants(grants: Grants): Grants {
  if (!isGrants(grants)) throw new TypeError(`invalid grants (store namespaces starting with "__" are reserved)`);
  const copy = structuredClone(grants) as { store?: readonly string[]; net?: readonly string[] };
  if (copy.store !== undefined) Object.freeze(copy.store);
  if (copy.net !== undefined) Object.freeze(copy.net);
  return Object.freeze(copy) as Grants;
}
