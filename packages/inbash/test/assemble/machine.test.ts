/**
 * The machine assembly: start opens the gate, then exec, then cron; the kernel's
 * capabilities are the runtime's; image progress lands in `detail.image`; and a kernel
 * that dies after boot (not while restoring, not once terminal) crashes the runtime.
 */
import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { script } from "../../src/core/command.ts";
import { createState } from "../../src/core/state.ts";
import { V86_CAPS } from "../../src/kernel/adapter.ts";
import { createMachine, type Machine } from "../../src/runtime/assemble/machine.ts";
import type { KernelSource } from "../../src/runtime/assemble/kernel.ts";
import type { GuestGate } from "../../src/runtime/machine/gate.ts";
import type { MachineSnapshots } from "../../src/runtime/machine/controller.ts";
import type { SnapshotInfo, SnapshotStore } from "../../src/rootfs/snapshot.ts";
import { createTestGuest, testAdapter, type TestAdapter } from "../../src/testing/index.ts";
import { imageDir } from "./helpers.ts";

let dir: string;
beforeAll(async () => {
  dir = await imageDir();
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const harness = (kernel: KernelSource | undefined, snapshots?: MachineSnapshots) => {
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
      setPool: (size) => ({ size, free: size, quarantined: 0 }),
      pool: () => ({ size: 16, free: 16, quarantined: 0 }),
      onPool: () => () => {},
    },
    cron: {
      open: async () => void order.push("cron.open"),
      wake: () => void order.push("cron.wake"),
      close: () => void order.push("cron.close"),
    },
    ...(snapshots === undefined ? {} : { snapshots }),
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

  describe("snapshot fallbacks and failed saves are visible", () => {
    const info = (kind: "session" | "golden"): SnapshotInfo => ({ kind, key: "k", savedAt: 1, bytes: 4, stored: 4, gzip: false, seq: 0, file: `${kind}.v86`, live: false });
    /** A store that serves `candidates` in order (each is rejected after a failed restore) and whose saves fail with ENOSPC. */
    const failingStore = (candidates: ("session" | "golden")[]): SnapshotStore & { readonly rejected: string[] } => {
      const queue = [...candidates];
      const rejected: string[] = [];
      return {
        rejected,
        key: async () => "k",
        // Not a testAdapter snapshot: restore throws state-mismatch.
        loadBest: async () => {
          const kind = queue[0];
          return kind === undefined ? null : { info: info(kind), state: new TextEncoder().encode("junk").buffer as ArrayBuffer };
        },
        save: async () => {
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        },
        reject: async (i) => void (rejected.push(i.kind), queue.shift()),
        prune: async () => 0,
        usage: async () => 0,
        list: async () => [],
        clear: async () => {},
      };
    };
    it("a candidate that fails to restore: restoreFallback names it and the reason, in the detail and a machine.phase event", async () => {
      const store = failingStore(["session", "golden"]);
      const { machine, state, errors } = harness(() => testAdapter(), { store, mode: "session" });
      const seen: { phase: string; detail: string | null }[] = [];
      state.events.subscribe((e) => {
        if (e.type === "machine.phase") seen.push(e.data as { phase: string; detail: string | null });
      });
      await machine.start();
      expect(store.rejected).toEqual(["session", "golden"]);
      const detail = machine.inspect().detail;
      expect(detail.restoreMs).toBeNull();
      expect(detail.phase).toBe("ready");
      // The last candidate to fall back is the one recorded.
      expect(detail.restoreFallback).toMatchObject({ candidate: "golden" });
      expect(detail.restoreFallback!.reason).toMatch(/restore failed: .*not a testAdapter snapshot/);
      expect(seen.filter((p) => p.detail?.includes("snapshot restore failed") && p.detail.includes("trying the next")).map((p) => p.detail!.split(" ")[0])).toEqual(["session", "golden"]);
      expect(errors.length).toBeGreaterThanOrEqual(2);
      await machine.cancel("test");
    });

    /** A store serving session then golden, honouring `skip`; records rejections. */
    const keepingStore = () => {
      const rejected: string[] = [];
      const skips: (readonly string[])[] = [];
      const gone = new Set<string>();
      const store: SnapshotStore = {
        key: async () => "k",
        loadBest: async (_k, _m, skip = []) => {
          skips.push([...skip]);
          const kind = (["session", "golden"] as const).find((c) => !gone.has(c) && !skip.includes(`${c}.v86`));
          return kind === undefined ? null : { info: info(kind), state: new TextEncoder().encode("junk").buffer as ArrayBuffer };
        },
        save: async () => {
          throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        },
        reject: async (i) => void (rejected.push(i.kind), gone.add(i.kind)),
        prune: async () => 0,
        usage: async () => 0,
        list: async () => [],
        clear: async () => {},
      };
      return { store, rejected, skips };
    };
    const timingOut = (restoreFails: number): (() => TestAdapter) => {
      let left = restoreFails;
      return () => {
        const adapter = testAdapter();
        const real = adapter.restore.bind(adapter);
        Object.assign(adapter, {
          restore: async (...args: Parameters<typeof real>) => {
            if (left-- > 0) throw new Error("handshake (restored) timed out after 20000 ms");
            return adapter.boot((({ state: _s, ...o }) => o)(args[0]));
          },
        });
        return adapter;
      };
    };

    it("a handshake timeout keeps every blob: the next candidate is tried, then a cold boot", async () => {
      const { store, rejected, skips } = keepingStore();
      const { machine } = harness(timingOut(99), { store, mode: "session" });
      await machine.start();
      expect(rejected).toEqual([]);
      expect(skips.at(-1)).toEqual(["session.v86", "golden.v86"]);
      const detail = machine.inspect().detail;
      expect(detail.restoreMs).toBeNull();
      expect(detail.restoreFallback).toMatchObject({ candidate: "golden" });
      expect(detail.restoreRetried).toBeUndefined();
      await machine.cancel("test");
    });

    it("a corrupt blob (restore throws) is rejected alone; the next candidate survives", async () => {
      const { store, rejected } = keepingStore();
      const { machine } = harness(() => testAdapter(), { store, mode: "session" });
      await machine.start();
      expect(rejected).toEqual(["session", "golden"]);
      await machine.cancel("test");
      const second = keepingStore();
      let n = 0;
      const { machine: m2 } = harness(() => {
        const adapter = testAdapter();
        const real = adapter.restore.bind(adapter);
        Object.assign(adapter, { restore: async (...a: Parameters<typeof real>) => (n++ < 2 ? Promise.reject(new Error("bad state")) : adapter.boot((({ state: _s, ...o }) => o)(a[0]))) });
        return adapter;
      }, { store: second.store, mode: "session" });
      await m2.start();
      expect(second.rejected).toEqual(["session"]);
      expect(m2.inspect().detail.restoreFallback).toMatchObject({ candidate: "session" });
      await m2.cancel("test");
    });

    it("a retry that succeeds leaves no restoreFallback and records restoreRetried", async () => {
      const { store, rejected } = keepingStore();
      let n = 0;
      const { machine } = harness(() => {
        const adapter = testAdapter();
        const real = adapter.restore.bind(adapter);
        Object.assign(adapter, { restore: async (...a: Parameters<typeof real>) => (n++ < 1 ? Promise.reject(new Error("transient")) : adapter.boot((({ state: _s, ...o }) => o)(a[0]))) });
        return adapter;
      }, { store, mode: "session" });
      await machine.start();
      expect(rejected).toEqual([]);
      const detail = machine.inspect().detail;
      expect(detail.restoreFallback ?? null).toBeNull();
      expect(detail.restoreRetried).toBe(true);
      await machine.cancel("test");
    });

    it("a failed save (ENOSPC) is recorded in detail.saveError and as a machine.phase event", async () => {
      const store = failingStore([]);
      const { machine, state } = harness(() => testAdapter(), { store, mode: "session" });
      const seen: string[] = [];
      state.events.subscribe((e) => {
        if (e.type === "machine.phase" && (e.data as { detail: string | null }).detail?.includes("save failed")) seen.push((e.data as { detail: string }).detail);
      });
      await machine.start();
      // The golden write runs in idle time after the cold boot.
      await vi.waitFor(() => expect(machine.inspect().detail.saveError).toMatchObject({ kind: "golden" }));
      await machine.cancel("test");
      // Shutdown's session save fails the same way.
      expect(machine.inspect().detail.saveError).toMatchObject({ kind: "session" });
      expect(machine.inspect().detail.saveError!.reason).toContain("ENOSPC");
      expect(seen.some((d) => d.startsWith("golden snapshot save failed: ENOSPC"))).toBe(true);
      expect(seen.some((d) => d.startsWith("session snapshot save failed: ENOSPC"))).toBe(true);
    });
  });
});
