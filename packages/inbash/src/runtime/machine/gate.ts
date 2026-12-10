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
 *  - `signal` on a queued id drops it: its exit settles
 *    `{ exitCode: null, signal, reason: "cancelled" }` and its pid rejects.
 *
 * @internal
 */
import { ControllerError, type Signal, type Unsubscribe } from "../../core/controller.ts";
import type { Guest, GuestExit, GuestRpcCall, GuestRpcResult, SpawnHandle, SpawnRequest } from "../../kernel/guest.ts";

type OutputListener = (stream: "stdout" | "stderr", bytes: Uint8Array, offset: number) => void;
type RpcHandler = (call: GuestRpcCall) => Promise<GuestRpcResult>;

interface Queued {
  readonly request: SpawnRequest;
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

export function createGuestGate(): GuestGate {
  let inner: Guest | null = null;
  let isOpen = false;
  let dead = false;
  let rpc: RpcHandler | null = null;
  let offInner: Unsubscribe | null = null;
  const queue: Queued[] = [];

  const need = (): Guest => {
    if (inner === null) throw new Error("the guest is not attached yet: start the machine first");
    return inner;
  };

  const send = (q: Queued): void => {
    let handle: SpawnHandle;
    try {
      handle = need().spawn(q.request);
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
      if (isOpen && inner !== null) return inner.spawn(request);
      const listeners = new Set<OutputListener>();
      let resolvePid!: (pid: number) => void;
      let rejectPid!: (error: unknown) => void;
      let resolveExit!: (exit: GuestExit) => void;
      let rejectExit!: (error: unknown) => void;
      const pid = new Promise<number>((res, rej) => ((resolvePid = res), (rejectPid = rej)));
      const exit = new Promise<GuestExit>((res, rej) => ((resolveExit = res), (rejectExit = rej)));
      // A dropped spawn rejects pid; mark it handled so nobody listening is not an unhandled rejection.
      pid.catch(() => {});
      queue.push({ request, listeners, resolvePid, rejectPid, resolveExit, rejectExit });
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
        const [q] = queue.splice(i, 1);
        q!.rejectPid(new Error(`spawn ${id} cancelled before it ran`));
        q!.resolveExit({ exitCode: null, signal, reason: "cancelled" });
        return;
      }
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
