/**
 * KernelAdapter: DESIGNED (ARCHITECTURE.md §4), types only. Nothing implements or
 * consumes these yet; card KA wraps v86Driver + agentGuest behind them.
 *
 * An adapter owns one machine: boot or restore it, hand back a GuestSession, halt,
 * run, save, destroy. Capabilities are data so the runtime can degrade: a verb whose
 * capability is false rejects with code `unsupported` instead of half-working.
 */
import type { Unsubscribe } from "../core/controller.ts";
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
