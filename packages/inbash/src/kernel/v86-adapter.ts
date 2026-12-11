/**
 * The v86 KernelAdapter (ARCHITECTURE.md §4a): today's `KernelDriver` (`v86Driver`:
 * in-process in Node, a dedicated Worker in browsers) plus `agentGuest` (inbashd
 * protocol), behind one interface. Both stay its internals; this file only wraps them.
 *
 * One adapter owns one machine. `boot` or `restore` may be called once; after a failed
 * boot or `destroy` the adapter is spent: create a new one (the machine controller
 * already uses a fresh driver per restore attempt).
 */
import type { BulkChannel } from "./adapter.ts";
import { checkBoot, gateGuest, V86_CAPS } from "./adapter.ts";
import type { AdapterBootOptions, GuestSession, KernelAdapter } from "./adapter.ts";
import type { Command } from "../core/command.ts";
import { v86Driver, type KernelDriver } from "./driver.ts";
import { V86_DRIVER_NAME } from "./errors.ts";
import { agentGuest } from "./guest.ts";

export interface V86AdapterOptions {
  /** v86's `build/v86.wasm` URL; required in browsers. */
  readonly wasmUrl?: string;
  /** Run v86 in a Worker. Default: true in browsers, false in Node. */
  readonly worker?: boolean;
  /** Command -> sh source. Default `render` from core/command.ts. */
  readonly render?: (command: Command) => string;
  /** Cold-boot handshake timeout. Default 120 s. */
  readonly handshakeMs?: number;
  /** Restore handshake timeout. Default 20 s: a loaded box restores slowly, and a timeout only skips the blob, it never deletes it. */
  readonly restoreHandshakeMs?: number;
}

/** virtio-console port of the raw bulk channel (guest /dev/vport0p2). */
const BULK_PORT = 2;
const COLD_HANDSHAKE_MS = 120_000;
const RESTORE_HANDSHAKE_MS = 20_000;

export function v86Adapter(options: V86AdapterOptions = {}): KernelAdapter {
  const caps = V86_CAPS;
  const downListeners = new Set<(error: Error) => void>();
  let driver: KernelDriver | null = null;
  let down: Error | null = null;
  // destroy is idempotent: every call after the first returns the first call's promise.
  let destroying: Promise<void> | null = null;
  const destroyOnce = (d: KernelDriver): Promise<void> => (destroying ??= d.destroy());

  const live = (): KernelDriver => {
    if (down) throw down;
    if (!driver) throw new Error("v86Adapter: no machine (call boot or restore first)");
    return driver;
  };

  const start = async (boot: AdapterBootOptions, state?: ArrayBuffer): Promise<GuestSession> => {
    checkBoot(caps, boot);
    if (driver) throw new Error("v86Adapter: this adapter already owns a machine; create a new adapter");
    const driverOptions = {
      ...(options.wasmUrl === undefined ? {} : { wasmUrl: options.wasmUrl }),
      ...(options.worker === undefined ? {} : { worker: options.worker }),
    };
    const d = await v86Driver(driverOptions)();
    driver = d;
    d.onDown?.((error) => {
      if (down) return;
      down = error;
      for (const listener of [...downListeners]) listener(error);
    });
    const guest = agentGuest(d, options.render ? { render: options.render } : undefined);
    try {
      await d.boot({
        image: boot.image,
        memoryBytes: boot.memoryBytes,
        network: boot.network,
        ...(state === undefined ? {} : { state }),
        ...(boot.signal === undefined ? {} : { signal: boot.signal }),
      });
      const handshake =
        state === undefined
          ? await guest.handshake("cold", options.handshakeMs ?? COLD_HANDSHAKE_MS)
          : await guest.handshake("restored", options.restoreHandshakeMs ?? RESTORE_HANDSHAKE_MS);
      const bulk: BulkChannel = {
        write: (bytes) => d.bulkWrite(BULK_PORT, bytes),
        onData: (listener) => d.onBulk(listener, BULK_PORT),
      };
      return { guest: gateGuest(guest, caps), handshake, bulk };
    } catch (error) {
      await destroyOnce(d).catch(() => {});
      throw error;
    }
  };

  return {
    name: V86_DRIVER_NAME,
    caps,
    boot: (boot) => start(boot),
    restore: ({ state, ...boot }) => start(boot, state),
    save: async () => live().saveState(),
    halt: async () => live().halt(),
    run: async () => live().run(),
    async destroy() {
      const d = driver;
      if (d) await destroyOnce(d);
    },
    onDown(listener) {
      downListeners.add(listener);
      return () => {
        downListeners.delete(listener);
      };
    },
  };
}
