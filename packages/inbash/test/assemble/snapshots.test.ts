/**
 * Snapshot wiring: the mode default follows the storage ("session" when persistent, else
 * "golden"), "off" builds no store at all, and the backend follows the platform (fs in
 * Node, OPFS when the browser has it, memory otherwise).
 */
import { describe, expect, it, vi } from "vitest";
import type { SnapshotStore, SnapshotStoreOptions } from "../../src/rootfs/snapshot.ts";
import { createSnapshots } from "../../src/runtime/assemble/snapshots.ts";

const spy = vi.hoisted(() => ({ calls: [] as SnapshotStoreOptions[] }));

vi.mock("../../src/rootfs/snapshot.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/rootfs/snapshot.ts")>();
  return {
    ...actual,
    snapshotStore: (options: SnapshotStoreOptions): SnapshotStore => {
      spy.calls.push(options);
      return { backend: options.backend } as unknown as SnapshotStore;
    },
  };
});

const withOpfs = (body: () => void): void => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { storage: { getDirectory: () => undefined } }, configurable: true });
  try {
    body();
  } finally {
    if (previous === undefined) delete (globalThis as { navigator?: unknown }).navigator;
    else Object.defineProperty(globalThis, "navigator", previous);
  }
};

describe("createSnapshots", () => {
  it("defaults the mode from the storage: persistent keeps a session, memory only a golden", () => {
    spy.calls.length = 0;
    expect(createSnapshots({ storage: "persistent", scope: "s", node: false })?.mode).toBe("session");
    expect(createSnapshots({ storage: "memory", scope: "s", node: false })?.mode).toBe("golden");
    expect(spy.calls.map((call) => call.backend)).toEqual(["memory", "memory"]);
  });

  it("an explicit mode wins over the storage default", () => {
    expect(createSnapshots({ mode: "golden", storage: "persistent", scope: "s", node: false })?.mode).toBe("golden");
    expect(createSnapshots({ mode: "session", storage: "memory", scope: "s", node: false })?.mode).toBe("session");
  });

  it('mode "off" builds no store and reports undefined', () => {
    spy.calls.length = 0;
    expect(createSnapshots({ mode: "off", storage: "persistent", scope: "s", node: false })).toBeUndefined();
    expect(spy.calls).toHaveLength(0);
  });

  it("backend: fs in Node, OPFS when the browser has it, memory otherwise", () => {
    spy.calls.length = 0;
    createSnapshots({ storage: "persistent", scope: "s", node: true });
    createSnapshots({ storage: "persistent", scope: "s", node: false });
    withOpfs(() => {
      createSnapshots({ storage: "persistent", scope: "s", node: false });
    });
    expect(spy.calls.map((call) => call.backend)).toEqual(["fs", "memory", "opfs"]);
    expect(spy.calls.map((call) => call.scope)).toEqual(["s", "s", "s"]);
  });
});
