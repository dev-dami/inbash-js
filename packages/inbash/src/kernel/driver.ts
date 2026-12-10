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
 */
import type { Unsubscribe } from "../core/controller.ts";
import type { ResolvedImage } from "../rootfs/image.ts";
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
   * Bytes from the bulk channel (virtio-console port 0, guest /dev/hvc0), in order.
   * Delivery is ordered with `onSerial` by arrival: bytes the guest wrote to hvc0
   * before a serial line are delivered before that line.
   */
  readonly onBulk: (listener: (bytes: Uint8Array) => void) => Unsubscribe;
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

export type KernelErrorCode = "memory" | "bios" | "boot-timeout" | "state-mismatch" | "destroyed";

export class KernelError extends Error {
  readonly code: KernelErrorCode;
  constructor(code: KernelErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Driver identity; part of the snapshot key. */
export const V86_DRIVER_NAME = "v86@0.5.494";

const MIB = 1024 * 1024;

/**
 * Real v86, in-process in Node; inside a dedicated Worker in browsers (keeps the
 * main thread free; `kernel/worker-driver.ts`, worker entry `v86.worker.js`).
 * Loads `v86` lazily so `inbash/command` users never pay for it.
 *
 * `worker` defaults to true in browsers and false in Node (which has no Web
 * Worker). `wasmUrl` (v86's `build/v86.wasm`, served by the app) is required in
 * browsers; relative URLs resolve against the page.
 */
export function v86Driver(options?: { readonly wasmUrl?: string; readonly worker?: boolean }): KernelDriverFactory {
  const o = options ?? {};
  return () => ((o.worker ?? !isNode()) ? createWorkerDriver(o) : createV86Driver(o));
}

function isNode(): boolean {
  return typeof (globalThis as { process?: { versions?: { node?: unknown } } }).process?.versions?.node === "string";
}

type V86Instance = import("v86").V86;
type V86Module = typeof import("v86");

/**
 * A dynamic import bundlers cannot see: the specifier is built at runtime and the
 * call carries webpack's and Vite's ignore comments, so browser bundles never try to
 * resolve Node built-ins or pull v86 into the main-thread bundle. Node-only paths.
 * @internal
 */
export const opaqueImport = (...parts: readonly string[]): Promise<unknown> => {
  const spec = parts.join("");
  return import(/* webpackIgnore: true */ /* @vite-ignore */ spec);
};

async function locateWasm(explicit: string | undefined): Promise<string> {
  if (explicit !== undefined) return explicit;
  const proc = (globalThis as { process?: { versions?: { node?: string } } }).process;
  if (typeof proc?.versions?.node !== "string") throw new KernelError("bios", "v86Driver: pass options.wasmUrl in browsers");
  const { createRequire } = (await opaqueImport("node", ":module")) as {
    createRequire: (url: string) => { resolve: (id: string) => string };
  };
  const require = createRequire(import.meta.url);
  return require.resolve("v86/build/v86.wasm");
}

/** The in-process driver; `v86.worker.ts` runs it inside the worker. @internal */
export function createV86Driver(options: {
  readonly wasmUrl?: string;
  /**
   * Loads v86. Default: an opaque import (Node). The worker entry passes a literal
   * `import("v86")` so the app's bundler puts v86 in the worker bundle only.
   */
  readonly loadV86?: () => Promise<V86Module>;
}): KernelDriver {
  let emulator: V86Instance | null = null;
  let destroyed = false;
  const listeners = new Set<(chunk: string) => void>();
  const bulkListeners = new Set<(bytes: Uint8Array) => void>();
  // Serial bytes arrive one event per byte, bulk bytes one event per virtqueue buffer.
  // Both go into one queue in arrival order and are delivered per macrotask, serial
  // runs batched into latin1 chunks.
  let queue: (number | Uint8Array)[] = [];
  let scheduled = false;
  const flush = (): void => {
    scheduled = false;
    const items = queue;
    queue = [];
    let run: number[] = [];
    const emitSerial = (): void => {
      if (run.length === 0) return;
      let chunk = "";
      for (let i = 0; i < run.length; i += 8192) chunk += String.fromCharCode(...run.slice(i, i + 8192));
      run = [];
      for (const listener of listeners) listener(chunk);
    };
    for (const item of items) {
      if (typeof item === "number") {
        run.push(item);
        continue;
      }
      emitSerial();
      for (const listener of bulkListeners) listener(item);
    }
    emitSerial();
  };
  const enqueue = (item: number | Uint8Array): void => {
    queue.push(item);
    if (!scheduled) {
      scheduled = true;
      setTimeout(flush, 0);
    }
  };
  const live = (): V86Instance => {
    if (destroyed) throw new KernelError("destroyed", "kernel driver destroyed");
    if (emulator === null) throw new KernelError("boot-timeout", "kernel not booted");
    return emulator;
  };

  const boot = async (o: KernelBootOptions): Promise<void> => {
    if (destroyed) throw new KernelError("destroyed", "kernel driver destroyed");
    if (emulator !== null) throw new Error("v86Driver: already booted");
    const m = o.image.manifest;
    if (o.memoryBytes <= 64 * MIB + m.initrd.bytes) {
      throw new KernelError("memory", `memoryBytes ${o.memoryBytes} must exceed 64 MiB + initrd (${m.initrd.bytes} bytes)`);
    }
    const [{ V86 }, wasmPath, kernel, initrd, seabios, vgabios] = await Promise.all([
      (options.loadV86 ?? (() => opaqueImport("v86") as Promise<V86Module>))(),
      locateWasm(options.wasmUrl),
      o.image.load(m.kernel),
      o.image.load(m.initrd),
      o.image.load(m.bios.seabios).catch((e: unknown) => {
        throw new KernelError("bios", `cannot load SeaBIOS: ${String(e)}`);
      }),
      o.image.load(m.bios.vgabios).catch((e: unknown) => {
        throw new KernelError("bios", `cannot load VGA BIOS: ${String(e)}`);
      }),
    ]);
    o.signal?.throwIfAborted();
    const net =
      o.network.mode === "fetch"
        ? { net_device: { type: "virtio", relay_url: "fetch", ...(o.network.proxy ? { cors_proxy: o.network.proxy } : {}) } }
        : o.network.mode === "wisp"
          ? { net_device: { type: "virtio", relay_url: o.network.url } }
          : {};
    const emu = new V86({
      wasm_path: wasmPath,
      bios: { buffer: seabios },
      vga_bios: { buffer: vgabios },
      memory_size: o.memoryBytes,
      vga_memory_size: 2 * MIB,
      bzimage: { buffer: kernel },
      initrd: { buffer: initrd },
      cmdline: m.cmdline,
      autostart: true,
      disable_keyboard: true,
      disable_mouse: true,
      disable_speaker: true,
      // Bulk channel (onBulk). v86 0.5.494 exposes 4 console ports; inbashd uses port 0.
      virtio_console: { type: "none" },
      ...(o.state ? { initial_state: { buffer: o.state } } : {}),
      ...net,
    } as ConstructorParameters<typeof V86>[0]);
    emulator = emu;
    emu.add_listener("serial0-output-byte", enqueue);
    emu.add_listener("virtio-console0-output-bytes", enqueue);
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        void destroy();
        reject(o.signal?.reason ?? new Error("aborted"));
      };
      o.signal?.addEventListener("abort", onAbort, { once: true });
      emu.add_listener("emulator-ready", () => {
        o.signal?.removeEventListener("abort", onAbort);
        resolve();
      });
    });
  };

  const destroy = async (): Promise<void> => {
    if (destroyed) return;
    destroyed = true;
    listeners.clear();
    bulkListeners.clear();
    const emu = emulator;
    emulator = null;
    if (emu !== null) await emu.destroy();
  };

  return {
    name: V86_DRIVER_NAME,
    boot,
    halt: async () => {
      await live().stop();
    },
    run: async () => {
      await live().run();
    },
    destroy,
    serialWrite: (data) => {
      live().serial0_send(data);
    },
    onSerial: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onBulk: (listener) => {
      bulkListeners.add(listener);
      return () => {
        bulkListeners.delete(listener);
      };
    },
    saveState: async () => live().save_state(),
  };
}
