/**
 * Guest gate: the Guest the exec runtime is built with, before the real one
 * exists. The driver factory is async and the machine can be paused, but
 * `createExecRuntime` needs a Guest at construction (it calls `onRpc`).
 *
 *  - `attach(inner)` hands over the real Guest once the driver is up; the RPC
 *    handler registered earlier is attached to it then.
 *  - `spawn` while the gate is closed (not booted yet, or machine paused)
 *    returns a deferred SpawnHandle and queues the RUN; `open()` sends queued
 *    RUNs in order and relays pid, exit and output.
 *  - `close("shutdown")` drains the queue (each settles cancelled); `kill()` then marks the
 *    gate dead: later spawns reject at once with ControllerError "machine-down".
 *  - `signal` TERM/KILL/INT/HUP on a queued id drops it: its exit settles
 *    `{ exitCode: null, signal, reason: "cancelled" }` and its pid rejects.
 *    STOP/CONT on a queued id is remembered and delivered once its PID arrives
 *    (it rejects `unsupported` at once when the kernel has no signals).
 *  - `signal` on a sent id whose PID frame has not arrived waits for it (up to
 *    PID_WAIT_MS): a SIG before PID finds no process group in the guest. If the
 *    process exits first, nothing is sent.
 *
 * @internal
 */
import { ControllerError, type Signal, type Unsubscribe } from "../../core/controller.ts";
import { unsupported, type Capabilities } from "../../kernel/adapter.ts";
import type { Guest, GuestExit, GuestRpcCall, GuestRpcResult, SpawnHandle, SpawnRequest } from "../../kernel/guest.ts";

type OutputListener = (stream: "stdout" | "stderr", bytes: Uint8Array, offset: number) => void;
type RpcHandler = (call: GuestRpcCall) => Promise<GuestRpcResult>;

/** How long a signal on a sent spawn waits for its PID frame before it is sent anyway. */
export const PID_WAIT_MS = 5_000;

interface Queued {
  readonly request: SpawnRequest;
  /** Last STOP/CONT asked for while queued; delivered after PID. */
  stop: "STOP" | "CONT" | null;
  readonly listeners: Set<OutputListener>;
  readonly resolvePid: (pid: number) => void;
  readonly rejectPid: (error: unknown) => void;
  readonly resolveExit: (exit: GuestExit) => void;
  readonly rejectExit: (error: unknown) => void;
}

export interface GuestGate extends Guest {
  /** Hand over the real Guest (once per boot). */
  readonly attach: (inner: Guest) => void;
  /** Send queued RUNs in order; later spawns go straight through. */
  readonly open: () => void;
  /** Queue spawns from now on (pause). "shutdown" also settles the queue as cancelled. */
  readonly close: (reason?: "shutdown") => void;
  /** End of shutdown: spawns reject with machine-down from now on. */
  readonly kill: () => void;
  readonly isOpen: () => boolean;
}

export interface GuestGateOptions {
  /** The running kernel's capabilities (null before boot). Gates STOP/CONT on queued spawns. */
  readonly caps?: () => Capabilities | null;
}

export function createGuestGate(options: GuestGateOptions = {}): GuestGate {
  let inner: Guest | null = null;
  let isOpen = false;
  let dead = false;
  let rpc: RpcHandler | null = null;
  let offInner: Unsubscribe | null = null;
  const queue: Queued[] = [];
  /** Sent spawns whose PID frame has not arrived: id -> settles at PID or exit. */
  const awaitingPid = new Map<string, Promise<"pid" | "exit">>();

  const track = (id: string, handle: SpawnHandle): SpawnHandle => {
    const settled = Promise.race([
      handle.pid.then(() => "pid" as const, () => "pid" as const),
      handle.exit.then(() => "exit" as const, () => "exit" as const),
    ]);
    awaitingPid.set(id, settled);
    void settled.then(() => {
      if (awaitingPid.get(id) === settled) awaitingPid.delete(id);
    });
    return handle;
  };

  /** "exit": the process ended before its PID frame; there is nothing to signal. */
  const waitPid = async (id: string): Promise<"pid" | "exit" | "timeout"> => {
    const pending = awaitingPid.get(id);
    if (pending === undefined) return "pid";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([pending, new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), PID_WAIT_MS)))]);
    clearTimeout(timer);
    return result;
  };

  const need = (): Guest => {
    if (inner === null) throw new Error("the guest is not attached yet: start the machine first");
    return inner;
  };

  const send = (q: Queued): void => {
    let handle: SpawnHandle;
    try {
      handle = track(q.request.id, need().spawn(q.request));
    } catch (error) {
      q.rejectPid(error);
      q.rejectExit(error);
      return;
    }
    handle.onOutput((stream, bytes, offset) => {
      for (const listener of q.listeners) listener(stream, bytes, offset);
    });
    handle.pid.then(q.resolvePid, q.rejectPid);
    handle.exit.then(q.resolveExit, q.rejectExit);
    if (q.stop === "STOP") {
      const stop = (): Promise<void> => need().signal(q.request.id, "STOP");
      handle.pid.then(stop, () => undefined).catch(() => undefined);
    }
  };

  return {
    attach(guest) {
      offInner?.();
      inner = guest;
      offInner = rpc === null ? null : guest.onRpc(rpc);
    },
    open() {
      isOpen = true;
      while (isOpen && queue.length > 0) send(queue.shift()!);
    },
    close(reason) {
      isOpen = false;
      if (reason !== "shutdown") return;
      for (const q of queue.splice(0)) {
        q.rejectPid(new Error(`spawn ${q.request.id} cancelled: the machine shut down`));
        q.resolveExit({ exitCode: null, signal: "KILL", reason: "cancelled" });
      }
    },
    kill() {
      dead = true;
      isOpen = false;
    },
    isOpen: () => isOpen,

    handshake: (via, timeoutMs) => need().handshake(via, timeoutMs),
    spawn(request) {
      if (dead) {
        const error = new ControllerError("machine-down", "machine:main", "the machine is down");
        const pid = Promise.reject<number>(error);
        const exit = Promise.reject<GuestExit>(error);
        pid.catch(() => {});
        exit.catch(() => {});
        return { id: request.id, pid, exit, onOutput: () => () => {} };
      }
      if (isOpen && inner !== null) return track(request.id, inner.spawn(request));
      const listeners = new Set<OutputListener>();
      let resolvePid!: (pid: number) => void;
      let rejectPid!: (error: unknown) => void;
      let resolveExit!: (exit: GuestExit) => void;
      let rejectExit!: (error: unknown) => void;
      const pid = new Promise<number>((res, rej) => ((resolvePid = res), (rejectPid = rej)));
      const exit = new Promise<GuestExit>((res, rej) => ((resolveExit = res), (rejectExit = rej)));
      // A dropped spawn rejects pid; mark it handled so nobody listening is not an unhandled rejection.
      pid.catch(() => {});
      queue.push({ request, stop: null, listeners, resolvePid, rejectPid, resolveExit, rejectExit });
      return {
        id: request.id,
        pid,
        exit,
        onOutput(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
    async signal(id: string, signal: Signal) {
      const i = queue.findIndex((q) => q.request.id === id);
      if (i >= 0) {
        if (signal === "STOP" || signal === "CONT") {
          const caps = options.caps?.() ?? null;
          if (caps !== null && !caps.signals) throw unsupported(`process:${id}`, `this kernel cannot deliver SIG${signal}`);
          queue[i]!.stop = signal;
          return;
        }
        const [q] = queue.splice(i, 1);
        q!.rejectPid(new Error(`spawn ${id} cancelled before it ran`));
        q!.resolveExit({ exitCode: null, signal, reason: "cancelled" });
        return;
      }
      if ((await waitPid(id)) === "exit") return;
      await need().signal(id, signal);
    },
    reap: () => (inner === null ? Promise.resolve() : inner.reap()),
    put: (path, data, mode) => need().put(path, data, mode),
    onRpc(handler) {
      rpc = handler;
      offInner?.();
      offInner = inner === null ? null : inner.onRpc(handler);
      return () => {
        if (rpc === handler) rpc = null;
        offInner?.();
        offInner = null;
      };
    },
    stats: () => (inner === null ? { frames: 0, noise: 0, running: 0 } : inner.stats()),
  };
}
