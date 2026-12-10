/**
 * The in-process v86 driver. Node runs it directly; browsers run it inside the
 * v86 worker (`v86.worker.ts`). It imports only types and `errors.ts`, so the
 * worker entry never pulls in `worker-driver.ts` (and its `new Worker(...)`).
 * @internal
 */
import type { KernelBootOptions, KernelDriver } from "./driver.ts";
import { KernelError, V86_DRIVER_NAME } from "./errors.ts";

const MIB = 1024 * 1024;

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
