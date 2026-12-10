import { describe, expect, it } from "vitest";
import type { Guest } from "../../src/kernel/guest.ts";
import { createGuestGate } from "../../src/runtime/machine/gate.ts";

const fakeInner = (): Guest =>
  ({
    handshake: async () => undefined,
    spawn: (request: { id: string }) => ({ id: request.id, pid: Promise.resolve(1), exit: new Promise(() => {}), onOutput: () => () => {} }),
    signal: async () => undefined,
    reap: async () => undefined,
    put: async () => undefined,
    onRpc: () => () => {},
    stats: () => ({ frames: 0, noise: 0, running: 0 }),
  }) as unknown as Guest;

const req = (id: string) => ({ id, command: { kind: "shell", script: "true" } }) as never;

describe("guest gate: dead after shutdown", () => {
  it("close(shutdown) settles queued spawns as cancelled", async () => {
    const gate = createGuestGate();
    gate.attach(fakeInner());
    const h = gate.spawn(req("a1"));
    const h2 = gate.spawn(req("a2"));
    gate.close("shutdown");
    expect(await h.exit).toEqual({ exitCode: null, signal: "KILL", reason: "cancelled" });
    expect((await h2.exit).reason).toBe("cancelled");
    await expect(h.pid).rejects.toThrow(/cancelled/);
  });

  it("plain close() keeps the queue (pause)", async () => {
    const gate = createGuestGate();
    gate.attach(fakeInner());
    const h = gate.spawn(req("b1"));
    gate.close();
    gate.open();
    expect(await h.pid).toBe(1);
  });

  it("spawn on a dead gate rejects at once with machine-down", async () => {
    const gate = createGuestGate();
    gate.attach(fakeInner());
    gate.open();
    gate.kill();
    const h = gate.spawn(req("c1"));
    await expect(h.pid).rejects.toMatchObject({ code: "machine-down" });
    await expect(h.exit).rejects.toMatchObject({ code: "machine-down" });
    expect(gate.isOpen()).toBe(false);
  });
});
