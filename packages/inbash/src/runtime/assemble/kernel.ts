/**
 * What `BootOptions.kernel` can be, resolved to one shape the machine controller drives:
 *
 *   KernelAdapter               one machine; boots once (a failed snapshot restore cannot
 *                               fall back to a cold boot on the same instance: pass a factory)
 *   () => KernelAdapter         a fresh adapter per boot attempt (the default: v86Adapter)
 *   KernelDriverFactory         compatibility: each driver is wrapped by `driverAdapter`
 *   { guest }                   a ready Guest (tests); no machine underneath
 *
 * A factory function is told apart from a driver factory by what it returns
 * (an adapter has `caps` and `restore`).
 */
import { checkBoot, gateGuest, V86_CAPS } from "../../kernel/adapter.ts";
import type { AdapterBootOptions, Capabilities, GuestSession, KernelAdapter } from "../../kernel/adapter.ts";
import type { KernelDriver, KernelDriverFactory } from "../../kernel/driver.ts";
import { agentGuest, type Guest } from "../../kernel/guest.ts";
import { v86Adapter } from "../../kernel/v86-adapter.ts";

export type KernelAdapterFactory = () => KernelAdapter | Promise<KernelAdapter>;
export type KernelSource = KernelAdapter | KernelAdapterFactory | KernelDriverFactory | { readonly guest: Guest };

/** The machine controller's view: make an adapter per boot attempt, or use a ready Guest. */
export type KernelPlan =
  | { readonly guest: Guest }
  | {
      readonly adapter: () => Promise<KernelAdapter>;
      /** Caps of the adapter in use (or the instance's), null until one exists. */
      readonly caps: () => Capabilities | null;
    };

const COLD_HANDSHAKE_MS = 120_000;
const RESTORE_HANDSHAKE_MS = 20_000;

const isAdapter = (value: unknown): value is KernelAdapter =>
  typeof value === "object" && value !== null && "caps" in value && "restore" in value && "boot" in value;

export function resolveKernel(source: KernelSource | undefined, handshakeMs?: number, restoreHandshakeMs?: number): KernelPlan {
  if (source !== undefined && typeof source === "object" && "guest" in source) return source;
  let current: Capabilities | null = null;
  if (isAdapter(source)) {
    let used = false;
    current = source.caps;
    return {
      caps: () => current,
      adapter: async () => {
        if (used) throw new Error("inbash: this KernelAdapter instance already booted once; pass a factory (() => adapter) so a failed snapshot restore can fall back to a fresh machine");
        used = true;
        return source;
      },
    };
  }
  const factory = source ?? ((): KernelAdapter => v86Adapter({ ...(handshakeMs === undefined ? {} : { handshakeMs }), ...(restoreHandshakeMs === undefined ? {} : { restoreHandshakeMs }) }));
  return {
    caps: () => current,
    adapter: async () => {
      const made: unknown = await (factory as () => unknown)();
      const adapter = isAdapter(made) ? made : driverAdapter(made as KernelDriver, handshakeMs, restoreHandshakeMs);
      current = adapter.caps;
      return adapter;
    },
  };
}

/** Compatibility: a KernelDriver (+ inbashd via agentGuest) as a KernelAdapter with V86_CAPS. */
export function driverAdapter(driver: KernelDriver, handshakeMs: number = COLD_HANDSHAKE_MS, restoreHandshakeMs: number = RESTORE_HANDSHAKE_MS): KernelAdapter {
  const caps = V86_CAPS;
  let destroying: Promise<void> | null = null;
  const start = async (boot: AdapterBootOptions, state?: ArrayBuffer): Promise<GuestSession> => {
    checkBoot(caps, boot);
    const guest = agentGuest(driver);
    await driver.boot({
      image: boot.image,
      memoryBytes: boot.memoryBytes,
      network: boot.network,
      ...(state === undefined ? {} : { state }),
      ...(boot.signal === undefined ? {} : { signal: boot.signal }),
    });
    const handshake = state === undefined ? await guest.handshake("cold", handshakeMs) : await guest.handshake("restored", restoreHandshakeMs);
    return { guest: gateGuest(guest, caps), handshake };
  };
  return {
    name: driver.name,
    caps,
    boot: (boot) => start(boot),
    restore: ({ state, ...boot }) => start(boot, state),
    save: () => driver.saveState(),
    halt: () => driver.halt(),
    run: () => driver.run(),
    destroy: () => (destroying ??= driver.destroy()),
    onDown: (listener) => driver.onDown?.(listener) ?? (() => {}),
  };
}
