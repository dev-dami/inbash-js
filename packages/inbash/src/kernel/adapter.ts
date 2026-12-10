/**
 * KernelAdapter (ARCHITECTURE.md §4a). Implementations: `v86Adapter` (kernel/v86-adapter.ts)
 * and the test double `testAdapter` (inbash/testing). The runtime does not consume adapters
 * yet; wiring into runtime/assemble follows card RD.
 *
 * An adapter owns one machine: boot or restore it, hand back a GuestSession, halt,
 * run, save, destroy. Capabilities are data so the runtime can degrade: a verb whose
 * capability is false rejects with ControllerError code `unsupported` instead of half-working.
 * `gateGuest` and `checkBoot` apply that rule the same way for every adapter.
 */
import { ControllerError } from "../core/controller.ts";
import type { Caps, ControllerId, Unsubscribe } from "../core/controller.ts";
import type { GuestNetwork } from "./driver.ts";
import type { Guest, Handshake } from "./guest.ts";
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

/** The capabilities v86 + inbashd have today (users and bulk land with cards SEC and BR). */
export const V86_CAPS: Capabilities = {
  processes: true,
  signals: true,
  snapshots: true,
  posix: true,
  users: false,
  networking: ["gateway", "fetch", "wisp"],
  bulk: false,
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

/** Reject boot options the adapter cannot honour (a NIC mode it does not declare). */
export function checkBoot(caps: Capabilities, options: AdapterBootOptions): void {
  if (!caps.networking.includes(options.network.mode)) {
    throw unsupported("machine:main", `network mode "${options.network.mode}" is not supported (adapter offers ${caps.networking.join(", ") || "none"})`);
  }
}

/**
 * Wrap a Guest so verbs outside `caps` reject `unsupported`:
 * !signals: any signal but TERM/KILL; !posix: script commands (argv only);
 * !processes: a spawn while another process is live. (`users` has no spawn field
 * until card SEC adds trust; it will gate trust "agent" here.)
 */
export function gateGuest(guest: Guest, caps: Capabilities): Guest {
  const live = new Set<string>();
  return {
    ...guest,
    spawn(request) {
      const target: ControllerId = `process:${request.id}`;
      if (!caps.posix && request.command.kind === "script") throw unsupported(target, "this kernel runs argv commands only (no POSIX shell)");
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

/** The snapshot boot path: restore when there is state and the adapter can, else cold boot. */
export function bootSession(adapter: KernelAdapter, options: AdapterBootOptions & { readonly state?: ArrayBuffer }): Promise<GuestSession> {
  const { state, ...boot } = options;
  return state !== undefined && adapter.caps.snapshots ? adapter.restore({ ...boot, state }) : adapter.boot(boot);
}
