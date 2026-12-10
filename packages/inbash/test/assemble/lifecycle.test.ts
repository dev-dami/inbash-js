/**
 * How a runtime ends: shutdown cancels the machine, then closes cron, store and exec,
 * drains the last event batch and closes the db only if the runtime opened it; a crash
 * settles processes, stops cron, kills the gate and fails the machine, in that order.
 */
import { describe, expect, it, vi } from "vitest";
import { createLifecycle, type LifecycleDeps } from "../../src/runtime/assemble/lifecycle.ts";

interface HarnessOptions {
  readonly status?: string;
  readonly opened?: boolean;
  readonly owned?: boolean;
  readonly closeError?: Error;
}

const harness = (options: HarnessOptions = {}) => {
  const order: string[] = [];
  const close = vi.fn(async () => {
    if (options.closeError !== undefined) throw options.closeError;
    order.push("db.close");
  });
  const opened = options.opened === false ? null : Promise.resolve({ close } as never);
  const deps = {
    machine: {
      inspect: () => ({ status: options.status ?? "running" }),
      cancel: async () => {
        order.push("machine.cancel");
        return { status: "cancelled" };
      },
      crashed: () => {
        order.push("machine.crashed");
        return true;
      },
    },
    gate: {
      close: (reason?: string) => void order.push(`gate.close:${reason ?? ""}`),
      kill: () => void order.push("gate.kill"),
    },
    exec: {
      machineDown: () => void order.push("exec.machineDown"),
      dispose: () => void order.push("exec.dispose"),
    },
    cron: { close: () => order.push("cron.close") },
    store: { dispose: () => order.push("store.dispose") },
    db: { opened: () => opened, owned: options.owned ?? true },
    drained: async () => void order.push("drained"),
    onError: (error: unknown) => void order.push(`onError:${String(error)}`),
  } as unknown as LifecycleDeps;
  return { order, lifecycle: createLifecycle(deps) };
};

describe("createLifecycle", () => {
  it("shutdown: cancel, then cron/store/exec, then drain and close the db it owns", async () => {
    const { order, lifecycle } = harness();
    await lifecycle.shutdown();
    expect(order).toEqual(["machine.cancel", "cron.close", "store.dispose", "exec.dispose", "drained", "db.close"]);
  });

  it("an injected db is never closed, but its events are still drained", async () => {
    const { order, lifecycle } = harness({ owned: false });
    await lifecycle.shutdown();
    expect(order).toEqual(["machine.cancel", "cron.close", "store.dispose", "exec.dispose", "drained"]);
  });

  it("nothing was opened: no drain, no close", async () => {
    const { order, lifecycle } = harness({ opened: false });
    await lifecycle.shutdown();
    expect(order).toEqual(["machine.cancel", "cron.close", "store.dispose", "exec.dispose"]);
  });

  it("a machine that already ended is not cancelled again", async () => {
    const { order, lifecycle } = harness({ status: "cancelled" });
    await lifecycle.shutdown();
    expect(order[0]).toBe("cron.close");
  });

  it("shutdown runs once, however often it is called", async () => {
    const { order, lifecycle } = harness();
    await Promise.all([lifecycle.shutdown(), lifecycle.shutdown()]);
    await lifecycle.shutdown();
    expect(order.filter((step) => step === "cron.close")).toHaveLength(1);
    expect(order.filter((step) => step === "db.close")).toHaveLength(1);
  });

  it("a failing db close is reported, not thrown", async () => {
    const boom = new Error("close failed");
    const { order, lifecycle } = harness({ closeError: boom });
    await expect(lifecycle.shutdown()).resolves.toBeUndefined();
    expect(order.some((step) => step.startsWith("onError:Error: close failed"))).toBe(true);
  });

  it("crash: settle processes, stop cron, close then kill the gate, fail the machine", () => {
    const { order, lifecycle } = harness();
    lifecycle.crashed(new Error("the worker died"));
    expect(order).toEqual(["exec.machineDown", "cron.close", "gate.close:shutdown", "gate.kill", "machine.crashed"]);
  });
});

describe("createLifecycle.persist", () => {
  const withStorage = async (storage: StorageManager | undefined, body: () => Promise<void>): Promise<void> => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", { value: storage === undefined ? {} : { storage }, configurable: true });
    try {
      await body();
    } finally {
      if (previous === undefined) delete (globalThis as { navigator?: unknown }).navigator;
      else Object.defineProperty(globalThis, "navigator", previous);
    }
  };

  it("no navigator.storage: nothing is persisted and the numbers are zeros", async () => {
    const { lifecycle } = harness();
    await withStorage(undefined, async () => {
      expect(await lifecycle.persist()).toEqual({ persisted: false, usage: 0, quota: 0 });
    });
  });

  it("reports what the browser answered", async () => {
    const { lifecycle } = harness();
    const storage = { persist: async () => true, estimate: async () => ({ usage: 12, quota: 34 }) } as unknown as StorageManager;
    await withStorage(storage, async () => {
      expect(await lifecycle.persist()).toEqual({ persisted: true, usage: 12, quota: 34 });
    });
  });
});
