/**
 * How a runtime ends: a crash (the driver died) or shutdown(), plus persist().
 *
 * Crash: settle live processes machine-down, stop cron, kill the gate (later spawns
 * reject machine-down), then fail the machine.
 * Shutdown (once): cancel the machine, close cron/store/exec, then hand the db over
 * only after the last event batch (the next boot starts above eventMaxSeq). An
 * injected db belongs to the caller and is never closed.
 */
import { isTerminal } from "../../core/controller.ts";
import type { CronRuntime } from "../cron/controller.ts";
import type { ExecRuntime } from "../exec/index.ts";
import type { GuestGate } from "../machine/gate.ts";
import type { StoreRuntime } from "../store/index.ts";
import type { LazyDb } from "./db.ts";
import type { Machine } from "./machine.ts";

export interface Quota {
  readonly persisted: boolean;
  readonly usage: number;
  readonly quota: number;
}

export interface LifecycleDeps {
  readonly machine: Pick<Machine, "inspect" | "cancel" | "crashed">;
  readonly gate: Pick<GuestGate, "close" | "kill">;
  readonly exec: Pick<ExecRuntime, "machineDown" | "dispose">;
  readonly cron: Pick<CronRuntime, "close">;
  readonly store: Pick<StoreRuntime, "dispose">;
  readonly db: Pick<LazyDb, "opened" | "owned">;
  readonly drained: () => Promise<void>;
  readonly onError: (error: unknown) => void;
}

export interface Lifecycle {
  readonly crashed: (error: Error) => void;
  readonly shutdown: () => Promise<void>;
  readonly persist: () => Promise<Quota>;
}

export function createLifecycle(deps: LifecycleDeps): Lifecycle {
  const { machine, gate, exec, cron, store, db, drained, onError } = deps;

  const crashed = (error: Error): void => {
    exec.machineDown(`the machine is down: ${error.message}`);
    cron.close();
    gate.close("shutdown");
    gate.kill();
    machine.crashed(error);
  };

  let closing: Promise<void> | null = null;
  const shutdown = (): Promise<void> =>
    (closing ??= (async () => {
      if (!isTerminal(machine.inspect().status)) await machine.cancel("shutdown").catch(onError);
      cron.close();
      store.dispose();
      exec.dispose();
      const opened = db.opened();
      if (opened !== null) {
        await drained();
        if (db.owned) await (await opened).close().catch(onError);
      }
    })());

  return { crashed, shutdown, persist };
}

async function persist(): Promise<Quota> {
  const storage = (globalThis as { navigator?: { storage?: StorageManager } }).navigator?.storage;
  if (storage?.persist === undefined || storage.estimate === undefined) return { persisted: false, usage: 0, quota: 0 };
  const persisted = await storage.persist();
  const { usage = 0, quota = 0 } = await storage.estimate();
  return { persisted, usage, quota };
}
