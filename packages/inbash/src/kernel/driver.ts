/**
 * KernelDriver: the raw seam to an emulator. One implementation ships
 * (`v86Driver`). It knows nothing about processes, framing or Ops: it moves
 * bytes on serial0, halts/runs the CPU, and saves/restores whole-machine state.
 *
 * Layering:  controllers -> Guest (kernel/guest.ts, agent protocol) -> KernelDriver -> v86
 *
 * Facts this seam is built on (P0 spike, agent/spike-v86 @29d9f38, Node 24, v86 0.5.494):
 *  - rootfs lives entirely in the initramfs (RAM). No 9p. The guest filesystem
 *    therefore only persists through `saveState` (see rootfs/snapshot.ts).
 *  - cold boot 8.3-11.6 s @128 MB; save_state 56 MB in 145-352 ms; restore 330 ms.
 *  - memory must exceed 64 MB + initrd size (initrd is loaded at a fixed 64 MB).
 *  - serial round trip median 10 ms; stop()/run() of the whole VM works.
 *  - guest HTTP works via relay "fetch" after `modprobe virtio_net` + static IP; DHCP fails.
 *  - K1: v86's UART has no baud throttle, but serial carries only ~136 KiB/s of payload
 *    (guest 8250 driver cost; host per-byte events ~1% of host CPU). virtio-console port 0
 *    (guest /dev/hvc0, `virtio_console.ko`) carries ~1.2 MiB/s with 64 KiB writes: `onBulk`.
 *  - BR: port 1 (guest /dev/vport0p1, a plain virtio port, not hvc1) carries RPC frames both
 *    ways: `onBulk(l, 1)` / `bulkWrite(1, ...)`.
 */
import type { Unsubscribe } from "../core/controller.ts";
import type { ResolvedImage } from "../rootfs/image.ts";
import { createV86Driver, opaqueImport } from "./v86-driver.ts";
import { createWorkerDriver } from "./worker-driver.ts";

export type GuestNetwork =
  /** No NIC. The guest reaches the network only through `inbash fetch` (host gateway, policy enforced). Default. */
  | { readonly mode: "gateway" }
  /**
   * v86 relay "fetch": a virtio NIC, HTTP only. The agent runs `modprobe virtio_net`
   * and sets 192.168.86.100/24 via 192.168.86.1 (DHCP does not work). In browsers every
   * request is CORS-bound; `proxy` rewrites URLs to a CORS proxy you run.
   */
  | { readonly mode: "fetch"; readonly proxy?: string }
  /** v86 wisp backend: TCP over a WebSocket to a wisp server you run. Untested. */
  | { readonly mode: "wisp"; readonly url: string };

export interface KernelBootOptions {
  readonly image: ResolvedImage;
  /** Must be > 64 MiB + initrd bytes; `boot` rejects with KernelError("memory") otherwise. */
  readonly memoryBytes: number;
  readonly network: GuestNetwork;
  /** Restore this v86 state instead of cold booting. Must match `snapshotKey` of these options. */
  readonly state?: ArrayBuffer;
  readonly signal?: AbortSignal;
}

export interface KernelDriver {
  /** `v86@0.5.494`; part of the snapshot key. */
  readonly name: string;
  /** Resolves when the emulator is running (cold: kernel started; restore: `emulator-ready`). The agent handshake is Guest's job. */
  readonly boot: (options: KernelBootOptions) => Promise<void>;
  /** v86 `stop()`: the emulated CPU halts. */
  readonly halt: () => Promise<void>;
  /** v86 `run()`. */
  readonly run: () => Promise<void>;
  readonly destroy: () => Promise<void>;
  /** Bytes to serial0 (guest ttyS0, read by inbashd). */
  readonly serialWrite: (data: string) => void;
  /** Bytes from serial0, in order, latin1-decoded chunks. */
  readonly onSerial: (listener: (chunk: string) => void) => Unsubscribe;
  /**
   * Bytes the guest wrote to virtio-console port `port` (default 0: guest /dev/hvc0,
   * process output; 1: /dev/vport0p1, INB2 RPC frames), in order. Delivery of every port is
   * ordered with `onSerial` by arrival: bytes the guest wrote to hvc0 before a serial
   * line are delivered before that line.
   */
  readonly onBulk: (listener: (bytes: Uint8Array) => void, port?: number) => Unsubscribe;
  /**
   * Bytes to the guest on virtio-console port `port` (guest /dev/hvc<port>). Resolves when
   * every byte is in a guest receive buffer. Calls on one port are written in call order,
   * never interleaved. Back-pressure: the driver only hands the guest as many bytes as it
   * has posted buffers for, and waits for the guest's queue notify (or polls) for more.
   */
  readonly bulkWrite: (port: number, bytes: Uint8Array) => Promise<void>;
  /** v86 `save_state()`: whole machine, RAM and initramfs included (~56 MB @128 MB). */
  readonly saveState: () => Promise<ArrayBuffer>;
  /**
   * The emulator died on its own (the v86 worker crashed): called once, with the cause.
   * Every later call rejects (serialWrite throws) with that error. Optional: the
   * in-process driver cannot die apart from the page.
   */
  readonly onDown?: (listener: (error: Error) => void) => Unsubscribe;
}

export type KernelDriverFactory = () => KernelDriver | Promise<KernelDriver>;

export { KernelError, V86_DRIVER_NAME, type KernelErrorCode } from "./errors.ts";
export { createV86Driver, opaqueImport };

/**
 * Real v86, in-process in Node; inside a dedicated Worker in browsers (keeps the
 * main thread free; `kernel/worker-driver.ts`, worker entry `v86.worker.js`).
 * Loads `v86` lazily so `@dev-dami/inbash/command` users never pay for it.
 *
 * `worker` defaults to true in browsers and false in Node (which has no Web
 * Worker). `wasmUrl` (v86's `build/v86.wasm`, served by the app) is required in
 * browsers; relative URLs resolve against the page.
 */
export function v86Driver(options?: {
  readonly wasmUrl?: string;
  readonly worker?: boolean;
  /** In-process driver only: false disables the bulkWrite notify hook (tests; default true). */
  readonly kickHook?: boolean;
}): KernelDriverFactory {
  const o = options ?? {};
  return () => ((o.worker ?? !isNode()) ? createWorkerDriver(o) : createV86Driver(o));
}

function isNode(): boolean {
  return typeof (globalThis as { process?: { versions?: { node?: unknown } } }).process?.versions?.node === "string";
}
