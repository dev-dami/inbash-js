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

/** Driver identity; part of the snapshot key. */
export const V86_DRIVER_NAME = "v86@0.5.494";

const MIB = 1024 * 1024;

/**
 * Real v86, in-process in Node; inside a dedicated Worker in browsers (keeps the
 * main thread free). Loads `v86` lazily so `inbash/command` users never pay for it.
 *
 * K1 ships the in-process path for both environments; `worker: true` is reserved
 * for card B (boot) and currently rejects.
 */
export function v86Driver(options?: { readonly wasmUrl?: string; readonly worker?: boolean }): KernelDriverFactory {
  return () => createV86Driver(options ?? {});
}

type V86Instance = import("v86").V86;

async function locateWasm(explicit: string | undefined): Promise<string> {
  if (explicit !== undefined) return explicit;
  const proc = (globalThis as { process?: { versions?: { node?: string } } }).process;
  if (typeof proc?.versions?.node !== "string") throw new KernelError("bios", "v86Driver: pass options.wasmUrl in browsers");
  // Variable specifier: keeps bundlers and browser type-checking away from node:module.
  const nodeModule = "node:module";
  const { createRequire } = (await import(nodeModule)) as {
    createRequire: (url: string) => { resolve: (id: string) => string };
  };
  const require = createRequire(import.meta.url);
  return require.resolve("v86/build/v86.wasm");
}

function createV86Driver(options: { readonly wasmUrl?: string; readonly worker?: boolean }): KernelDriver {
  let emulator: V86Instance | null = null;
  let destroyed = false;
  const listeners = new Set<(chunk: string) => void>();
  // Serial bytes arrive one event per byte; batch them into latin1 chunks per macrotask.
  let pending: number[] = [];
  let scheduled = false;
  const flush = (): void => {
    scheduled = false;
    if (pending.length === 0) return;
    const bytes = pending;
    pending = [];
    let chunk = "";
    for (let i = 0; i < bytes.length; i += 8192) chunk += String.fromCharCode(...bytes.slice(i, i + 8192));
    for (const listener of listeners) listener(chunk);
  };
  const onByte = (byte: number): void => {
    pending.push(byte);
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
    if (options.worker === true) throw new Error("v86Driver: worker mode is not implemented yet");
    const m = o.image.manifest;
    if (o.memoryBytes <= 64 * MIB + m.initrd.bytes) {
      throw new KernelError("memory", `memoryBytes ${o.memoryBytes} must exceed 64 MiB + initrd (${m.initrd.bytes} bytes)`);
    }
    const [{ V86 }, wasmPath, kernel, initrd, seabios, vgabios] = await Promise.all([
      import("v86"),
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
      ...(o.state ? { initial_state: { buffer: o.state } } : {}),
      ...net,
    } as ConstructorParameters<typeof V86>[0]);
    emulator = emu;
    emu.add_listener("serial0-output-byte", onByte);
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
    saveState: async () => live().save_state(),
  };
}
