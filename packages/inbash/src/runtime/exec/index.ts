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
 * `start: false` is local-only: it is not part of ExecSpec, so a replayed or
 * forwarded exec op always starts.
 *
 * `reap()` settles every live process as failed (signal KILL, code
 * "machine-down") and REAPs the guest. `machineDown()` only settles them, for
 * when the guest is gone or restored and no EXIT will ever arrive.
 */
import { toCommand } from "../../core/command.ts";
import type { CommandInput } from "../../core/command.ts";
import { serializeError } from "../../core/controller.ts";
import type { ControllerId, Listener, Snapshot, Unsubscribe } from "../../core/controller.ts";
import { envelope } from "../../core/ops.ts";
import type { Dispatch, ExecSpec, OpHandlers } from "../../core/ops.ts";
import type { StateWriter } from "../../core/state.ts";
import type { Guest, GuestRpc, GuestRpcResult } from "../../kernel/guest.ts";
import type { ExecController, ExecOptions, Process } from "../process.ts";
import { ProcessController } from "./process.ts";

export { ProcessController, PROCESS_CAPS, DEFAULT_GRACE_MS, DEFAULT_MAX_BUFFER } from "./process.ts";
export type { ProcessInit, ProcessDeps } from "./process.ts";

/** Handles one guest CLI call. `processId` is the calling process, or null. Throw to answer `ok: false`. */
export type ExecRpcRouter = (processId: ControllerId<"process"> | null, request: GuestRpc) => Promise<GuestRpcResult>;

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
}

export interface ExecRuntime {
  readonly exec: ExecController;
  readonly handlers: Pick<OpHandlers, "exec">;
  /** Settle every live process (failed, KILL, machine-down), then REAP the guest. */
  readonly reap: () => Promise<void>;
  /** Settle every live process (failed, KILL, machine-down) without talking to the guest. */
  readonly machineDown: (message?: string) => void;
  /** Detach the RPC router. */
  readonly dispose: () => void;
}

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
  /** Controllers built by exec() whose envelope has not reached the handler yet. */
  const pending = new Map<string, { readonly proc: ProcessController; readonly start: boolean }>();

  const build = (spec: ExecSpec): ProcessController => {
    const proc = new ProcessController(
      { state, guest, now },
      {
        guestId: nextId(),
        command: spec.command,
        parent: spec.parent ?? null,
        ...(spec.label !== undefined && { label: spec.label }),
        ...(spec.reject !== undefined && { reject: spec.reject }),
        ...(spec.maxBuffer !== undefined && { maxBuffer: spec.maxBuffer }),
        ...(spec.graceMs !== undefined && { graceMs: spec.graceMs }),
        ...(spec.timeoutMs !== undefined && { timeoutMs: spec.timeoutMs }),
      },
    );
    processes.set(proc.id, proc);
    return proc;
  };

  const run = (command: CommandInput, opts: ExecOptions = {}): Process => {
    const { start = true, ...rest } = opts;
    const spec: ExecSpec = { ...stripUndefined(rest), command: toCommand(command) };
    const proc = build(spec);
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
      const next = [...processes.keys()].flatMap((id) => (snap.controllers.get(id) as Snapshot<"process"> | undefined) ?? []);
      if (next.length === last.length && next.every((s, i) => s === last[i])) return;
      last = next;
      listener(next);
    });
  };

  const controller: ExecController = Object.assign(run, {
    get: (id: ControllerId<"process">): Process | undefined => processes.get(id),
    list: (): readonly Process[] => [...processes.values()],
    observe,
  });

  const offRpc = guest.onRpc(async (call): Promise<GuestRpcResult> => {
    if (options.rpc === undefined) return { ok: false, code: "no-handler", message: "no guest RPC router is attached" };
    try {
      return await options.rpc(call.from === null ? null : `process:${call.from}`, call.rpc);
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
    async reap() {
      for (const p of all()) p.down("the guest was reaped");
      await guest.reap();
    },
    machineDown(message) {
      for (const p of all()) p.down(message);
    },
    dispose() {
      offRpc();
    },
  };
}

function stripUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}
