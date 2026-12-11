/**
 * @dev-dami/inbash/testing. TEST DOUBLES ONLY. Never ship this in an app.
 *
 * `TestGuest` implements `Guest` with scripted responses keyed by the
 * *canonical Command* (never by parsing shell). It does not run anything and
 * is not a shell. Use it for controller unit tests; anything that claims
 * Linux behaviour must be tested against real v86 (vitest project "kernel").
 */
import { canonical, describe } from "../core/command.ts";
import type { Command } from "../core/command.ts";
import type { Signal } from "../core/controller.ts";
import type { Guest, GuestExit, GuestRpcCall, GuestRpcResult, SpawnHandle } from "../kernel/guest.ts";

export interface Scripted {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  /** Delay before exit, ms (virtual time when the test uses fake timers). */
  readonly durationMs?: number;
  /** Never exit until signalled (for pause/cancel tests). */
  readonly hang?: boolean;
  /** At spawn, send this guest CLI call to the onRpc handler (from = the process id), as `inbash store ...` would. */
  readonly rpc?: GuestRpcCall["rpc"];
}

/**
 * A scripted Guest test double. Responses are looked up by `canonical(command)`;
 * the command text is never parsed or run.
 */
export interface TestGuest extends Guest {
  /**
   * Register the response for one command (replaces an earlier one). Unscripted
   * commands exit 127 with stderr `no script for: <describe>` plus the canonical key.
   */
  readonly script: (command: Command, response: Scripted) => void;
  /** Signals received, in order, for assertions. */
  readonly signals: () => readonly { readonly id: string; readonly signal: Signal; readonly beforePid?: true }[];
  /** Simulate a guest CLI call (inbash store/fetch). */
  readonly rpc: (call: Omit<GuestRpcCall, "n">) => Promise<GuestRpcResult>;
}

export interface TestGuestOptions {
  /**
   * Delay the PID frame by this many ms (virtual time under fake timers). Like inbashd,
   * a signal that arrives before the PID finds no process group: it is recorded in
   * `signals()` with `beforePid: true` and has no effect.
   */
  readonly pidDelayMs?: number;
}

interface Running {
  readonly exit: (result: GuestExit) => void;
  /** The PID frame has been sent. */
  pidSent: boolean;
  stopped: boolean;
  /** A timed exit that came due while stopped; it happens on CONT. */
  due: GuestExit | null;
  timer: ReturnType<typeof setTimeout> | null;
}

const KILLING: ReadonlySet<Signal> = new Set(["TERM", "KILL", "INT", "HUP"]);
const encoder = new TextEncoder();

/** Create the scripted Guest test double. See `TestGuest`. */
export function createTestGuest(options: TestGuestOptions = {}): TestGuest {
  const scripts = new Map<string, Scripted>();
  const running = new Map<string, Running>();
  const received: { readonly id: string; readonly signal: Signal; readonly beforePid?: true }[] = [];
  let rpcHandler: ((call: GuestRpcCall) => Promise<GuestRpcResult>) | null = null;
  let nextPid = 100;
  let nextRpc = 0;

  const spawn = (request: { readonly id: string; readonly command: Command }): SpawnHandle => {
    if (running.has(request.id)) throw new Error(`TestGuest: process ${request.id} is already running`);
    const key = canonical(request.command);
    const response: Scripted = scripts.get(key) ?? {
      stderr: `TestGuest: no script for: ${describe(request.command)}\ncanonical key: ${key}\n`,
      exitCode: 127,
    };
    const listeners = new Set<(stream: "stdout" | "stderr", bytes: Uint8Array, offset: number) => void>();
    let settle!: (result: GuestExit) => void;
    const exit = new Promise<GuestExit>((resolve) => (settle = resolve));

    const emit = (stream: "stdout" | "stderr", text: string | undefined): void => {
      if (!text) return;
      const bytes = encoder.encode(text);
      for (const listener of listeners) listener(stream, bytes, 0);
    };
    const entry: Running = {
      pidSent: options.pidDelayMs === undefined,
      stopped: false,
      due: null,
      timer: null,
      exit(result) {
        if (running.get(request.id) !== entry) return;
        if (entry.timer !== null) clearTimeout(entry.timer);
        running.delete(request.id);
        if (result.signal === null) {
          emit("stdout", response.stdout);
          emit("stderr", response.stderr);
        }
        settle(result);
      },
    };
    running.set(request.id, entry);
    if (response.rpc && rpcHandler) void rpcHandler({ n: ++nextRpc, from: request.id, rpc: response.rpc });
    if (!response.hang) {
      entry.timer = setTimeout(() => {
        entry.timer = null;
        const result: GuestExit = { exitCode: response.exitCode ?? 0, signal: null };
        if (entry.stopped) entry.due = result;
        else entry.exit(result);
      }, response.durationMs ?? 0);
    }
    const pid = nextPid++;
    const pidFrame =
      options.pidDelayMs === undefined
        ? Promise.resolve(pid)
        : new Promise<number>((resolve) =>
            setTimeout(() => {
              entry.pidSent = true;
              resolve(pid);
            }, options.pidDelayMs),
          );
    return {
      id: request.id,
      pid: pidFrame,
      exit,
      onOutput(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
  };

  const signal = async (id: string, sig: Signal): Promise<void> => {
    const entry = running.get(id);
    if (entry && !entry.pidSent) {
      received.push({ id, signal: sig, beforePid: true });
      return;
    }
    received.push({ id, signal: sig });
    if (!entry) return;
    if (KILLING.has(sig)) entry.exit({ exitCode: null, signal: sig });
    else if (sig === "STOP") entry.stopped = true;
    else if (sig === "CONT") {
      entry.stopped = false;
      if (entry.due) entry.exit(entry.due);
    }
  };

  return {
    script(command, response) {
      scripts.set(canonical(command), response);
    },
    signals: () => [...received],
    async rpc(call) {
      const full: GuestRpcCall = { ...call, n: ++nextRpc };
      if (!rpcHandler) return { ok: false, code: "no-handler", message: "TestGuest: no onRpc handler registered" };
      return rpcHandler(full);
    },
    async handshake(via) {
      return { agentVersion: "test", via, orphans: [] };
    },
    spawn,
    signal,
    async reap() {
      for (const entry of [...running.values()]) entry.exit({ exitCode: null, signal: "KILL" });
    },
    async put() {},
    onRpc(handler) {
      rpcHandler = handler;
      return () => {
        if (rpcHandler === handler) rpcHandler = null;
      };
    },
    stats: () => ({ frames: 0, noise: 0, running: running.size }),
  };
}

export { testAdapter, TEST_BOOT, FULL_CAPS, type TestAdapter, type TestAdapterOptions } from "./test-adapter.ts";
export { runConformance, conformanceScripts, type AdapterFactory, type ConformanceOptions, type ConformanceTestApi } from "./conformance.ts";
