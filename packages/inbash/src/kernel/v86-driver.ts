/**
 * The in-process v86 driver. Node runs it directly; browsers run it inside the
 * v86 worker (`v86.worker.ts`). It imports only types and `errors.ts`, so the
 * worker entry never pulls in `worker-driver.ts` (and its `new Worker(...)`).
 * @internal
 */
import type { KernelBootOptions, KernelDriver } from "./driver.ts";
import { KernelError, V86_DRIVER_NAME } from "./errors.ts";
import { opaqueImport } from "./opaque-import.ts";

const MIB = 1024 * 1024;
/** Virtio-console ports the driver relays (0: process output, 1: INB2 RPC frames). */
const CONSOLE_PORTS = [0, 1, 2] as const;
/** Bytes per `virtio-consoleN-input-bytes` send: one guest receive buffer (Linux posts PAGE_SIZE buffers; v86 truncates to the buffer). */
const INPUT_CHUNK = 4096;
/** With the notify hook installed, a wait still ends after this long (guards a notify the hook missed). */
const KICK_GUARD_MS = 50;

/** Counters for bulkWrite back-pressure; tests assert the notify hook fired. @internal */
export interface BulkStats {
  /** True when the receive-queue notify hook is installed (else bulkWrite polls per macrotask). */
  readonly hooked: boolean;
  /** Guest receive-queue notifies seen by the hook. */
  readonly kicks: number;
  /** Times bulkWrite ran out of guest buffers and waited. */
  readonly waits: number;
  /** True when port 1 is kept a generic port (/dev/vport0p1) instead of an hvc console. */
  readonly port1Generic: boolean;
}

/** Minimal shape of v86 internals bulkWrite touches (names survive the release build). */
interface VirtQueueLike {
  has_request(): boolean;
}
interface IoEntryLike {
  write16: (this: unknown, value: number) => void;
}
interface V86Internals {
  v86?: {
    cpu?: {
      devices?: {
        virtio_console?: {
          virtio?: { queues?: VirtQueueLike[]; pci_bars?: ({ entries?: IoEntryLike[] } | undefined)[] };
          SendEvent?: (this: unknown, port: number, event: number, value: number) => void;
        };
      };
    };
  };
  bus: { send(name: string, value: unknown): void };
}

/** Next macrotask: setImmediate (Node), else a MessageChannel post (browsers/workers; no 4 ms timer clamp). */
const yieldMacrotask: (fn: () => void) => void = (() => {
  const si = (globalThis as { setImmediate?: (fn: () => void) => void }).setImmediate;
  if (typeof si === "function") return (fn: () => void) => si(fn);
  if (typeof MessageChannel === "function") {
    const ch = new MessageChannel();
    const waiting: (() => void)[] = [];
    ch.port1.onmessage = () => waiting.shift()?.();
    return (fn: () => void) => {
      waiting.push(fn);
      ch.port2.postMessage(0);
    };
  }
  return (fn: () => void) => void setTimeout(fn, 0);
})();

type V86Instance = import("v86").V86;
type V86Module = typeof import("v86");

export { opaqueImport };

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
  /**
   * Install the receive-queue notify hook (default true). false, or env
   * INBASH_NO_KICK_HOOK=1, leaves bulkWrite on its fallback: one macrotask poll per wait.
   */
  readonly kickHook?: boolean;
}): KernelDriver & { readonly bulkStats: () => BulkStats } {
  let emulator: V86Instance | null = null;
  let destroyed = false;
  const listeners = new Set<(chunk: string) => void>();
  const bulkListeners = new Map<number, Set<(bytes: Uint8Array) => void>>(CONSOLE_PORTS.map((p) => [p, new Set()]));
  // Serial bytes arrive one event per byte, bulk bytes one event per virtqueue buffer
  // (tagged by port). All go into one queue in arrival order and are delivered per
  // macrotask, serial runs batched into latin1 chunks.
  type Item = number | { readonly port: number; readonly bytes: Uint8Array };
  let queue: Item[] = [];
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
      for (const listener of bulkListeners.get(item.port) ?? []) listener(item.bytes);
    }
    emitSerial();
  };
  const enqueue = (item: Item): void => {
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

  // bulkWrite back-pressure. The guest posts receive buffers and notifies (a 16-bit
  // write to the notify BAR at offset 0, where v86 0.5.494 runs an empty handler for
  // every receive queue). The hook wraps that io-port entry's write16 to wake writers.
  const stats = { hooked: false, kicks: 0, waits: 0, port1Generic: false };
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  const kickHook = options.kickHook ?? env?.INBASH_NO_KICK_HOOK !== "1";
  let kickWaiters: (() => void)[] = [];
  const kicked = (): void => {
    stats.kicks++;
    const waiting = kickWaiters;
    kickWaiters = [];
    for (const wake of waiting) wake();
  };
  const installKickHook = (emu: V86Instance): void => {
    const vc = (emu as unknown as V86Internals).v86?.cpu?.devices?.virtio_console;
    // v86 answers every guest PORT_READY with CONSOLE_PORT (event 4), which makes the port
    // an hvc tty. hvc input runs 16 bytes per hvc_poll pass in the guest (1 MiB host->guest:
    // 4.7 s); a generic port (/dev/vport0p1) copies whole buffers (0.4 s). The guest sends
    // PORT_READY after emulator-ready, so dropping that one event here is in time.
    const send = vc?.SendEvent;
    if (vc !== undefined && typeof send === "function") {
      vc.SendEvent = function (this: unknown, port: number, event: number, value: number): void {
        if (port >= 1 && event === 4) return;
        send.call(this, port, event, value);
      };
      stats.port1Generic = true;
    }
    if (!kickHook) return;
    const entry = vc?.virtio?.pci_bars?.[1]?.entries?.[0];
    if (entry === undefined || typeof entry.write16 !== "function") return;
    const original = entry.write16;
    entry.write16 = function (this: unknown, value: number): void {
      original.call(this, value);
      kicked();
    };
    stats.hooked = true;
  };
  const waitForBuffers = (): Promise<void> =>
    new Promise((resolve) => {
      stats.waits++;
      if (!stats.hooked) return yieldMacrotask(resolve);
      const timer = setTimeout(resolve, KICK_GUARD_MS);
      kickWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  const writeChains = new Map<number, Promise<void>>();
  const pumpWrite = async (port: number, bytes: Uint8Array): Promise<void> => {
    const name = `virtio-console${port}-input-bytes`;
    let off = 0;
    while (off < bytes.length) {
      const emu = live() as unknown as V86Internals;
      const q = emu.v86?.cpu?.devices?.virtio_console?.virtio?.queues?.[port === 0 ? 0 : 2 * port + 2];
      if (q === undefined) throw new Error(`v86Driver: no receive queue for virtio-console port ${port}`);
      // bus.send is synchronous; each send fills exactly one posted guest buffer.
      while (off < bytes.length && q.has_request()) {
        const n = Math.min(INPUT_CHUNK, bytes.length - off);
        emu.bus.send(name, bytes.subarray(off, off + n));
        off += n;
      }
      if (off < bytes.length) await waitForBuffers();
    }
  };
  const bulkWrite = (port: number, bytes: Uint8Array): Promise<void> => {
    try {
      live();
    } catch (e) {
      return Promise.reject(e);
    }
    const prev = writeChains.get(port) ?? Promise.resolve();
    const next = prev.then(() => pumpWrite(port, bytes));
    // The chain survives a failed write; the caller sees that write's error.
    writeChains.set(
      port,
      next.catch(() => {}),
    );
    return next;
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
      // Bulk channel (onBulk). v86 0.5.494 fixes the console at 4 ports (`this.ports=4` in libv86); inbashd uses 0 (output), 1 (RPC), 2 (raw bulk).
      virtio_console: { type: "none" },
      ...(o.state ? { initial_state: { buffer: o.state } } : {}),
      ...net,
    } as ConstructorParameters<typeof V86>[0]);
    emulator = emu;
    emu.add_listener("serial0-output-byte", enqueue);
    // v86's typings only name port 0's event; the emulator emits one per port.
    const addListener = emu.add_listener.bind(emu) as (event: string, listener: (bytes: Uint8Array) => void) => void;
    for (const port of CONSOLE_PORTS) addListener(`virtio-console${port}-output-bytes`, (bytes) => enqueue({ port, bytes }));
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        void destroy();
        reject(o.signal?.reason ?? new Error("aborted"));
      };
      o.signal?.addEventListener("abort", onAbort, { once: true });
      emu.add_listener("emulator-ready", () => {
        o.signal?.removeEventListener("abort", onAbort);
        installKickHook(emu);
        resolve();
      });
    });
  };

  const destroy = async (): Promise<void> => {
    if (destroyed) return;
    destroyed = true;
    listeners.clear();
    for (const set of bulkListeners.values()) set.clear();
    kicked();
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
    onBulk: (listener, port = 0) => {
      const set = bulkListeners.get(port);
      if (set === undefined) throw new Error(`v86Driver: virtio-console port ${port} is not relayed`);
      set.add(listener);
      return () => {
        set.delete(listener);
      };
    },
    bulkWrite,
    bulkStats: () => ({ ...stats }),
    saveState: async () => live().save_state(),
  };
}
