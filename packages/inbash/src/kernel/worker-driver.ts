/**
 * KernelDriver over postMessage: v86 runs in a dedicated module Worker
 * (`v86.worker.ts`, built as `v86.worker.js` next to this module) and this side
 * proxies boot / halt / run / saveState / destroy and the serial and bulk
 * channels. The guest protocol is unchanged: the worker runs the same
 * in-process driver and forwards its serial and bulk deliveries in their
 * arrival order, and this side hands each one to listeners as it arrives.
 *
 * Large payloads move, not copy: the image buffers and `state` passed to boot
 * are transferred to the worker (they are detached afterwards), and saveState's
 * buffer is transferred back.
 *
 * @internal
 */
import type { Unsubscribe } from "../core/controller.ts";
import type { ImageManifest } from "../rootfs/image.ts";
import type { GuestNetwork, KernelBootOptions, KernelDriver } from "./driver.ts";
import { KernelError, V86_DRIVER_NAME, type KernelErrorCode } from "./errors.ts";

/** Main thread -> worker. */
export type ToWorker =
  | {
      readonly t: "boot";
      readonly id: number;
      readonly wasmUrl: string;
      readonly manifest: ImageManifest;
      /** Artifact path -> bytes (transferred). */
      readonly files: Readonly<Record<string, ArrayBuffer>>;
      readonly memoryBytes: number;
      readonly network: GuestNetwork;
      readonly state?: ArrayBuffer;
    }
  | { readonly t: "call"; readonly id: number; readonly method: "halt" | "run" | "saveState" | "destroy" }
  /** bulkWrite: `bytes` is transferred; the reply comes when the guest has every byte. */
  | { readonly t: "bulk-write"; readonly id: number; readonly port: number; readonly bytes: Uint8Array }
  | { readonly t: "serial"; readonly data: string };

/** Worker -> main thread. Serial and bulk messages are posted in arrival order. */
export type FromWorker =
  | { readonly t: "serial"; readonly chunk: string }
  | { readonly t: "bulk"; readonly port: number; readonly bytes: Uint8Array }
  | { readonly t: "reply"; readonly id: number; readonly ok: true; readonly value?: ArrayBuffer }
  | { readonly t: "reply"; readonly id: number; readonly ok: false; readonly error: SerializedError };

export interface SerializedError {
  readonly message: string;
  readonly code?: KernelErrorCode;
}

/** How long destroy waits for the worker to tear v86 down before terminating it. */
const DESTROY_GRACE_MS = 2_000;

export function createWorkerDriver(options: { readonly wasmUrl?: string }): KernelDriver {
  let worker: Worker | null = null;
  let booted = false;
  let destroyed = false;
  /** Set when the worker errors (`error` / `messageerror`): every later call fails with it. */
  let dead: Error | null = null;
  let nextId = 1;
  const downListeners = new Set<(error: Error) => void>();
  const pending = new Map<number, { resolve: (value: ArrayBuffer | undefined) => void; reject: (error: Error) => void }>();
  const listeners = new Set<(chunk: string) => void>();
  const bulkListeners = new Map<number, Set<(bytes: Uint8Array) => void>>();

  const failAll = (error: Error): void => {
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };

  const onMessage = (event: MessageEvent<FromWorker>): void => {
    const msg = event.data;
    if (msg.t === "serial") {
      for (const listener of listeners) listener(msg.chunk);
      return;
    }
    if (msg.t === "bulk") {
      for (const listener of bulkListeners.get(msg.port) ?? []) listener(msg.bytes);
      return;
    }
    const waiter = pending.get(msg.id);
    if (waiter === undefined) return;
    pending.delete(msg.id);
    if (msg.ok) waiter.resolve(msg.value);
    else waiter.reject(msg.error.code === undefined ? new Error(msg.error.message) : new KernelError(msg.error.code, msg.error.message));
  };

  const spawn = (): Worker => {
    if (typeof Worker !== "function") throw new KernelError("bios", "v86Driver({ worker: true }) needs a Web Worker (browsers); Node runs v86 in-process");
    // Literal `new Worker(new URL(...), { type: "module" })`: Vite, webpack 5 and Next detect this form and bundle the worker.
    const w = new Worker(new URL("./v86.worker.js", import.meta.url), { type: "module", name: "inbash-v86" });
    w.addEventListener("message", onMessage);
    w.addEventListener("error", (event) => {
      event.preventDefault();
      die(new Error(`v86 worker failed: ${event.message || "could not load v86.worker.js"}`));
    });
    w.addEventListener("messageerror", () => die(new Error("v86 worker: message could not be deserialized")));
    return w;
  };

  /** The worker is gone: reject what is pending and everything later; tell onDown listeners once. */
  const die = (error: Error): void => {
    if (dead !== null || destroyed) return;
    dead = error;
    failAll(error);
    const w = worker;
    worker = null;
    w?.terminate();
    // Before boot resolved, boot's own rejection carries the error; after, nobody else would.
    if (!booted) return;
    for (const listener of [...downListeners]) listener(error);
    downListeners.clear();
  };

  const request = (w: Worker, msg: ToWorker, transfer: Transferable[] = []): Promise<ArrayBuffer | undefined> =>
    new Promise((resolve, reject) => {
      if (!("id" in msg)) throw new Error("request needs an id");
      if (dead !== null) return reject(dead);
      pending.set(msg.id, { resolve, reject });
      w.postMessage(msg, transfer);
    });

  const call = (method: "halt" | "run" | "saveState"): Promise<ArrayBuffer | undefined> => {
    if (destroyed) return Promise.reject(new KernelError("destroyed", "kernel driver destroyed"));
    if (dead !== null) return Promise.reject(dead);
    if (worker === null || !booted) return Promise.reject(new KernelError("boot-timeout", "kernel not booted"));
    return request(worker, { t: "call", id: nextId++, method });
  };

  const destroy = async (): Promise<void> => {
    if (destroyed) return;
    destroyed = true;
    listeners.clear();
    bulkListeners.clear();
    downListeners.clear();
    const w = worker;
    worker = null;
    if (w === null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<void>((resolve) => (timer = setTimeout(resolve, DESTROY_GRACE_MS)));
    await Promise.race([request(w, { t: "call", id: nextId++, method: "destroy" }).catch(() => undefined), grace]);
    clearTimeout(timer);
    w.terminate();
    failAll(new KernelError("destroyed", "kernel driver destroyed"));
  };

  const boot = async (o: KernelBootOptions): Promise<void> => {
    if (destroyed) throw new KernelError("destroyed", "kernel driver destroyed");
    if (worker !== null) throw new Error("v86Driver: already booted");
    if (options.wasmUrl === undefined) throw new KernelError("bios", "v86Driver: pass options.wasmUrl (v86's build/v86.wasm) in browsers");
    const m = o.image.manifest;
    // The worker resolves URLs against its own script, so make them absolute here.
    const wasmUrl = new URL(options.wasmUrl, (globalThis as { location?: { href: string } }).location?.href).href;
    const [kernel, initrd, seabios, vgabios] = await Promise.all([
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
    if (destroyed) throw new KernelError("destroyed", "kernel driver destroyed");
    const w = spawn();
    worker = w;
    const files = { [m.kernel.path]: kernel, [m.initrd.path]: initrd, [m.bios.seabios.path]: seabios, [m.bios.vgabios.path]: vgabios };
    const transfer: Transferable[] = [kernel, initrd, seabios, vgabios];
    if (o.state !== undefined) transfer.push(o.state);
    const onAbort = (): void => void destroy();
    o.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await request(
        w,
        {
          t: "boot",
          id: nextId++,
          wasmUrl,
          manifest: m,
          files,
          memoryBytes: o.memoryBytes,
          network: o.network,
          ...(o.state === undefined ? {} : { state: o.state }),
        },
        transfer,
      );
    } catch (error) {
      if (o.signal?.aborted) throw o.signal.reason ?? error;
      await destroy();
      throw error;
    } finally {
      o.signal?.removeEventListener("abort", onAbort);
    }
    o.signal?.throwIfAborted();
    booted = true;
  };

  return {
    name: V86_DRIVER_NAME,
    boot,
    halt: async () => {
      await call("halt");
    },
    run: async () => {
      await call("run");
    },
    destroy,
    serialWrite: (data) => {
      if (destroyed) throw new KernelError("destroyed", "kernel driver destroyed");
      if (dead !== null) throw dead;
      if (worker === null || !booted) throw new KernelError("boot-timeout", "kernel not booted");
      worker.postMessage({ t: "serial", data } satisfies ToWorker);
    },
    onSerial: (listener): Unsubscribe => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onBulk: (listener, port = 0): Unsubscribe => {
      let set = bulkListeners.get(port);
      if (set === undefined) bulkListeners.set(port, (set = new Set()));
      set.add(listener);
      return () => {
        set.delete(listener);
      };
    },
    bulkWrite: async (port, bytes) => {
      if (destroyed) throw new KernelError("destroyed", "kernel driver destroyed");
      if (dead !== null) throw dead;
      if (worker === null || !booted) throw new KernelError("boot-timeout", "kernel not booted");
      // Own the bytes so the buffer can be transferred, not cloned (the caller keeps its array).
      const copy = bytes.slice();
      await request(worker, { t: "bulk-write", id: nextId++, port, bytes: copy }, [copy.buffer]);
    },
    onDown: (listener): Unsubscribe => {
      if (dead !== null && booted) {
        queueMicrotask(() => listener(dead!));
        return () => {};
      }
      downListeners.add(listener);
      return () => {
        downListeners.delete(listener);
      };
    },
    saveState: async () => {
      const state = await call("saveState");
      if (state === undefined) throw new Error("v86 worker: saveState returned no state");
      return state;
    },
  };
}
