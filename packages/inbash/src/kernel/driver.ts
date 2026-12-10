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
 */
import type { Unsubscribe } from "../core/controller.ts";
import type { ResolvedImage } from "../rootfs/image.ts";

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
  /** v86 `save_state()`: whole machine, RAM and initramfs included (~56 MB @128 MB). */
  readonly saveState: () => Promise<ArrayBuffer>;
}

export type KernelDriverFactory = () => KernelDriver | Promise<KernelDriver>;

export type KernelErrorCode = "memory" | "bios" | "boot-timeout" | "state-mismatch" | "destroyed";

export class KernelError extends Error {
  readonly code: KernelErrorCode;
  constructor(code: KernelErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Real v86, in-process in Node; inside a dedicated Worker in browsers (keeps the
 * main thread free). Loads `v86` lazily so `inbash/command` users never pay for it.
 */
export function v86Driver(options?: { readonly wasmUrl?: string; readonly worker?: boolean }): KernelDriverFactory {
  void options;
  throw new Error("not implemented");
}
