/**
 * The machine assembly: start opens the gate, then exec, then cron; the kernel's
 * capabilities are the runtime's; image progress lands in `detail.image`; and a kernel
 * that dies after boot (not while restoring, not once terminal) crashes the runtime.
 */
import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { script } from "../../src/core/command.ts";
import { createState } from "../../src/core/state.ts";
import { V86_CAPS } from "../../src/kernel/adapter.ts";
import { createMachine, type Machine } from "../../src/runtime/assemble/machine.ts";
import type { KernelSource } from "../../src/runtime/assemble/kernel.ts";
import type { GuestGate } from "../../src/runtime/machine/gate.ts";
import { createTestGuest, testAdapter, type TestAdapter } from "../../src/testing/index.ts";
import { imageDir } from "./helpers.ts";

let dir: string;
beforeAll(async () => {
  dir = await imageDir();
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const harness = (kernel: KernelSource | undefined) => {
  const order: string[] = [];
  const crashes: Error[] = [];
  const errors: unknown[] = [];
  const state = createState();
  const gate = {
    attach: () => {},
    open: () => void order.push("gate.open"),
    close: (reason?: string) => void order.push(`gate.close:${reason ?? ""}`),
    kill: () => void order.push("gate.kill"),
    isOpen: () => true,
  } as unknown as GuestGate;
  const machine: Machine = createMachine({
    state,
    memoryBytes: 1024 * 1024,
    role: "leader",
    network: { mode: "gateway" },
    gate,
    kernel,
    image: { dir },
    exec: {
      machineUp: () => void order.push("exec.machineUp"),
      machineDown: () => void order.push("exec.machineDown"),
    },
    cron: {
      open: async () => void order.push("cron.open"),
      wake: () => void order.push("cron.wake"),
      close: () => void order.push("cron.close"),
    },
    onError: (error) => errors.push(error),
    onCrash: (error) => crashes.push(error),
  });
  return { machine, order, crashes, errors, state };
};

describe("createMachine", () => {
  it("start: boot, then gate.open, exec.machineUp and cron.open, in that order", async () => {
    const made: TestAdapter[] = [];
    const { machine, order } = harness(() => {
      const adapter = testAdapter();
      made.push(adapter);
      return adapter;
    });
    await machine.start();
    expect(made[0]!.calls()).toMatchObject({ boot: 1, destroy: 0 });
    expect(order).toEqual(["gate.open", "exec.machineUp", "cron.open"]);
    expect(machine.inspect()).toMatchObject({ status: "running", detail: { phase: "ready" } });
    expect(machine.fetchingImage()).toBe(false);
    await machine.cancel("test");
    expect(order).toContain("exec.machineDown");
  });

  it("capabilities: the adapter's once it runs, the plan's before, null with no kernel plan", async () => {
    expect(harness(undefined).machine.capabilities()).toBeNull();
    // An injected guest with no declared caps is trusted to be v86-like.
    expect(harness({ guest: createTestGuest() }).machine.capabilities()).toEqual(V86_CAPS);

    const adapter = testAdapter({ snapshots: false, users: true });
    const { machine } = harness(() => adapter);
    await machine.start();
    expect(machine.capabilities()).toEqual(adapter.caps);
    expect(machine.kernelCaps()).toEqual(adapter.caps);
    await machine.cancel("test");
  });

  it("image progress lands in detail.image", () => {
    const { machine } = harness(undefined);
    machine.imageFetched(3, 10);
    expect(machine.inspect().detail.image).toEqual({ id: "", bytesFetched: 3, bytesTotal: 10 });
  });

  it("a kernel that dies after boot crashes the runtime", async () => {
    const made: TestAdapter[] = [];
    const { machine, crashes } = harness(() => {
      const adapter = testAdapter();
      adapter.script(script("sleep 100"), { hang: true });
      made.push(adapter);
      return adapter;
    });
    await machine.start();
    made[0]!.crash(new Error("the worker died"));
    expect(crashes.map((error) => error.message)).toEqual(["the worker died"]);
    await machine.cancel("test");
  });

  it("a death once the machine has ended is not a crash", async () => {
    const made: TestAdapter[] = [];
    const { machine, crashes } = harness(() => {
      const adapter = testAdapter();
      made.push(adapter);
      return adapter;
    });
    await machine.start();
    await machine.cancel("test");
    made[0]!.crash(new Error("late death"));
    expect(crashes).toHaveLength(0);
  });

  it("a start that fails tears the adapter down and fails the machine", async () => {
    const made: TestAdapter[] = [];
    const { machine, state } = harness(() => {
      const adapter = testAdapter();
      Object.assign(adapter, { boot: async () => Promise.reject(new Error("boot went wrong")) });
      made.push(adapter);
      return adapter;
    });
    await expect(machine.start()).rejects.toThrow("boot went wrong");
    expect(made[0]!.calls().destroy).toBe(1);
    expect(machine.inspect()).toMatchObject({ status: "failed", detail: { phase: "down" } });
    expect(state.list("machine")).toHaveLength(1);
  });
});
