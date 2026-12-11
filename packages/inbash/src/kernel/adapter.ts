/**
 * KernelAdapter (ARCHITECTURE.md §4a). Implementations: `v86Adapter` (kernel/v86-adapter.ts)
 * and the test double `testAdapter` (@dev-dami/inbash/testing).
 *
 * An adapter owns one machine: boot or restore it, hand back a GuestSession, halt,
 * run, save, destroy. Capabilities are data so the runtime can degrade: a verb whose
 * capability is false rejects with ControllerError code `unsupported` instead of half-working.
 * `gateGuest` and `checkBoot` apply that rule the same way for every adapter.
 */
import { ControllerError } from "../core/controller.ts";
import type { Command } from "../core/command.ts";
import type { Caps, ControllerId, Signal, Unsubscribe } from "../core/controller.ts";
import type { GuestNetwork } from "./driver.ts";
import type { Guest, GuestExit, GuestRpcCall, GuestRpcResult, Handshake } from "./guest.ts";
import type { ResolvedImage } from "../rootfs/image.ts";

/** What a kernel can do. The conformance kit runs the suites whose capability is true. */
export interface Capabilities {
  /** More than one process at a time with its own pid. False: one-shot run (unikernel, WASI). */
  readonly processes: boolean;
  /** SIGSTOP/CONT/TERM/KILL reach the process group. False: pause/resume reject `unsupported`. */
  readonly signals: boolean;
  /** save/restore of the whole machine. False: every boot is cold, no session restore. */
  readonly snapshots: boolean;
  /** A POSIX shell and coreutils (`sh -c`, pipes, FIFOs). False: commands must be argv only. */
  readonly posix: boolean;
  /** Distinct uids (trust "agent"). False: every process runs with one identity; agent trust rejects. */
  readonly users: boolean;
  /** Guest NIC modes beyond the host gateway. */
  readonly networking: readonly GuestNetwork["mode"][];
  /** Host<->guest bulk byte channel (bridge v2). False: files and big replies go over control only. */
  readonly bulk: boolean;
}

export interface AdapterBootOptions {
  readonly image: ResolvedImage;
  readonly memoryBytes: number;
  readonly network: GuestNetwork;
  readonly signal?: AbortSignal;
}

/** A bulk duplex channel (bridge v2). `write` resolves once the guest has taken the bytes. */
export interface BulkChannel {
  readonly write: (bytes: Uint8Array) => Promise<void>;
  readonly onData: (listener: (bytes: Uint8Array) => void) => Unsubscribe;
}

/** A live, handshaken guest. Today's `Guest` plus how it came up. */
export interface GuestSession {
  readonly guest: Guest;
  readonly handshake: Handshake;
  /** Present when caps.bulk: the bridge v2 port. */
  readonly bulk?: BulkChannel;
}

export interface KernelAdapter {
  /** `v86@0.5.494`; part of the snapshot key. */
  readonly name: string;
  readonly caps: Capabilities;
  /** Cold boot and agent handshake. */
  readonly boot: (options: AdapterBootOptions) => Promise<GuestSession>;
  /** Restore a saved machine and handshake. Rejects `unsupported` when !caps.snapshots. */
  readonly restore: (options: AdapterBootOptions & { readonly state: ArrayBuffer }) => Promise<GuestSession>;
  /** Rejects `unsupported` when !caps.snapshots. */
  readonly save: () => Promise<ArrayBuffer>;
  readonly halt: () => Promise<void>;
  readonly run: () => Promise<void>;
  readonly destroy: () => Promise<void>;
  /** The machine died on its own; called once. */
  readonly onDown: (listener: (error: Error) => void) => Unsubscribe;
  /** Extra named byte channels an adapter offers (debug consoles). Optional. */
  readonly channels?: Readonly<Record<string, BulkChannel>>;
}

/** The capabilities v86 + inbashd have: users (SEC); bulk is the raw virtio-console port 2 (/dev/vport0p2). */
export const V86_CAPS: Capabilities = {
  processes: true,
  signals: true,
  snapshots: true,
  posix: true,
  users: true,
  networking: ["gateway", "fetch", "wisp"],
  // virtio-console port 2 (guest /dev/vport0p2): raw bytes, no framing; ports 0 and 1 carry the agent's own.
  bulk: true,
};

/** Every capability true (the default for `testAdapter`). */
export const FULL_CAPS: Capabilities = {
  processes: true,
  signals: true,
  snapshots: true,
  posix: true,
  users: true,
  networking: ["gateway", "fetch", "wisp"],
  bulk: true,
};

export function unsupported(target: ControllerId, message: string): ControllerError {
  return new ControllerError("unsupported", target, message);
}

/**
 * Process controller caps for an adapter. Without `signals`, pause/resume are false.
 * Cancel stays: TERM/KILL mean "end this process", which every adapter must provide
 * (a one-shot engine ends the instance).
 */
export function processCaps(caps: Capabilities): Caps<"process"> {
  return {
    start: "spawn",
    pause: caps.signals ? "SIGSTOP" : false,
    resume: caps.signals ? "SIGCONT" : false,
    cancel: "SIGTERM-then-SIGKILL",
  };
}

/** Caps used before the machine reports a kernel: no signals, so no SIGSTOP/SIGCONT is advertised. */
const UNREPORTED_CAPS: Capabilities = { ...V86_CAPS, signals: false };

/**
 * Process caps resolved at verb time: each read asks `get()` for the running kernel's
 * capabilities, so a process created before the adapter exists never advertises more than
 * the adapter that eventually runs it. Most restrictive until the machine reports caps.
 */
export function lazyProcessCaps(get: () => Capabilities | null | undefined): Caps<"process"> {
  const now = (): Caps<"process"> => processCaps(get() ?? UNREPORTED_CAPS);
  return {
    get start() {
      return now().start;
    },
    get pause() {
      return now().pause;
    },
    get resume() {
      return now().resume;
    },
    get cancel() {
      return now().cancel;
    },
  };
}

/** Reject boot options the adapter cannot honour (a NIC mode it does not declare). */
export function checkBoot(caps: Capabilities, options: AdapterBootOptions): void {
  if (!caps.networking.includes(options.network.mode)) {
    throw unsupported("machine:main", `network mode "${options.network.mode}" is not supported (adapter offers ${caps.networking.join(", ") || "none"})`);
  }
}

/**
 * Wrap a Guest so verbs outside `caps` reject `unsupported`:
 * !signals: any signal but TERM/KILL; !posix: script commands (argv only);
 * !processes: a spawn while another process is live; !users: trust "agent".
 */
export function gateGuest(guest: Guest, caps: Capabilities): Guest {
  const live = new Set<string>();
  return {
    ...guest,
    spawn(request) {
      const target: ControllerId = `process:${request.id}`;
      if (!caps.posix && request.command.kind === "script") throw unsupported(target, "this kernel runs argv commands only (no POSIX shell)");
      if (!caps.users && request.trust === "agent") throw unsupported(target, "this kernel has no distinct users (trust \"agent\" needs caps.users)");
      if (!caps.processes && live.size > 0) throw unsupported(target, "this kernel runs one process at a time");
      const handle = guest.spawn(request);
      live.add(request.id);
      const done = (): void => {
        live.delete(request.id);
      };
      handle.exit.then(done, done);
      return handle;
    },
    async signal(id, signal) {
      if (!caps.signals && signal !== "TERM" && signal !== "KILL") throw unsupported(`process:${id}`, `this kernel cannot deliver SIG${signal}`);
      return guest.signal(id, signal);
    },
  };
}

/** One run of a one-shot engine (WASI, unikernel). Resolve with the exit code; honour `abort` (TERM/KILL, REAP). */
export type OneShotRun = (
  command: Command,
  io: { readonly write: (stream: "stdout" | "stderr", bytes: Uint8Array) => void; readonly abort: AbortSignal },
) => Promise<number>;

export interface OneShotOptions {
  /** Reported as the handshake's agentVersion. */
  readonly name: string;
  /** Write a file into the engine's filesystem. Absent: put rejects `unsupported`. */
  readonly put?: Guest["put"];
}

/**
 * A Guest for adapters without processes (caps.processes false): one run at a time.
 * It synthesises what inbashd would send: PID (always 1, at once), output with
 * running offsets, and EXIT. TERM/KILL abort the run and settle the exit with that
 * signal; STOP/CONT reject `unsupported`; REAP aborts the live run.
 */
export function oneShotGuest(run: OneShotRun, options: OneShotOptions): Guest {
  let live: { readonly id: string; readonly abort: AbortController; readonly settle: (exit: GuestExit) => void } | null = null;
  let rpc: ((call: GuestRpcCall) => Promise<GuestRpcResult>) | null = null;
  const kill = (signal: Signal): void => {
    if (live === null) return;
    const { abort, settle } = live;
    settle({ exitCode: null, signal });
    abort.abort(new Error(`SIG${signal}`));
  };
  return {
    handshake: async (via) => ({ agentVersion: options.name, via, orphans: [] }),
    spawn(request) {
      const target: ControllerId = `process:${request.id}`;
      if (live !== null) throw unsupported(target, "this kernel runs one process at a time");
      const listeners = new Set<(stream: "stdout" | "stderr", bytes: Uint8Array, offset: number) => void>();
      const offsets = { stdout: 0, stderr: 0 };
      const abort = new AbortController();
      let settle!: (exit: GuestExit) => void;
      const exit = new Promise<GuestExit>((resolve) => {
        let done = false;
        settle = (value) => {
          if (done) return;
          done = true;
          if (live?.id === request.id) live = null;
          resolve(value);
        };
      });
      live = { id: request.id, abort, settle };
      const write = (stream: "stdout" | "stderr", bytes: Uint8Array): void => {
        if (abort.signal.aborted) return;
        const offset = offsets[stream];
        offsets[stream] += bytes.length;
        for (const listener of [...listeners]) listener(stream, bytes, offset);
      };
      // Start on a microtask so the caller can attach onOutput first, as with a real RUN.
      void Promise.resolve()
        .then(() => run(request.command, { write, abort: abort.signal }))
        .then(
          (code) => settle({ exitCode: code, signal: null }),
          (error: unknown) => {
            if (abort.signal.aborted) return;
            const message = error instanceof Error ? error.message : String(error);
            write("stderr", new TextEncoder().encode(`${message}\n`));
            settle({ exitCode: 1, signal: null });
          },
        );
      return {
        id: request.id,
        pid: Promise.resolve(1),
        exit,
        onOutput(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
    async signal(id, signal) {
      if (signal !== "TERM" && signal !== "KILL") throw unsupported(`process:${id}`, `this kernel cannot deliver SIG${signal}`);
      if (live?.id === id) kill(signal);
    },
    async reap() {
      kill("KILL");
    },
    put: options.put ?? (async (path) => Promise.reject(unsupported("machine:main", `this kernel has no filesystem to write ${path}`))),
    onRpc(handler) {
      rpc = handler;
      return () => {
        if (rpc === handler) rpc = null;
      };
    },
    stats: () => ({ frames: 0, noise: 0, running: live === null ? 0 : 1 }),
  };
}

/** The snapshot boot path: restore when there is state and the adapter can, else cold boot. */
export function bootSession(adapter: KernelAdapter, options: AdapterBootOptions & { readonly state?: ArrayBuffer }): Promise<GuestSession> {
  const { state, ...boot } = options;
  return state !== undefined && adapter.caps.snapshots ? adapter.restore({ ...boot, state }) : adapter.boot(boot);
}
