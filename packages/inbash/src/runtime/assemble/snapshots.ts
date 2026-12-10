/**
 * Snapshot wiring for the machine controller. Session snapshots keep the guest
 * filesystem across reloads; golden ones only skip the cold boot. The backend follows
 * the platform: fs in Node, OPFS when the browser has it, memory otherwise.
 */
import { snapshotStore, type SnapshotMode } from "../../rootfs/snapshot.ts";
import type { MachineSnapshots } from "../machine/controller.ts";

export interface SnapshotOptions {
  readonly mode?: SnapshotMode | undefined;
  readonly storage: "persistent" | "memory";
  readonly scope: string;
  readonly node: boolean;
}

/** The machine's `snapshots` dep, or undefined when snapshots are off. */
export function createSnapshots(options: SnapshotOptions): MachineSnapshots | undefined {
  const mode: SnapshotMode = options.mode ?? (options.storage === "persistent" ? "session" : "golden");
  if (mode === "off") return undefined;
  const hasOpfs = typeof (globalThis as { navigator?: { storage?: { getDirectory?: unknown } } }).navigator?.storage?.getDirectory === "function";
  return { store: snapshotStore({ scope: options.scope, backend: options.node ? "fs" : hasOpfs ? "opfs" : "memory" }), mode };
}
