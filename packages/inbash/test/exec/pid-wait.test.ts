// A signal before the PID frame finds no process group in the guest: the gate and the
// process wait for the PID (or the exit) before signalling. TestGuest `pidDelayMs`
// drops such early signals as inbashd would, so a lost cancel shows as a live process.
import { afterEach, describe, expect, it, vi } from "vitest";
import { script } from "../../src/core/command.ts";
import { ControllerError } from "../../src/core/controller.ts";
import { FULL_CAPS } from "../../src/kernel/adapter.ts";
import type { Guest, GuestExit } from "../../src/kernel/guest.ts";
import { createGuestGate, PID_WAIT_MS } from "../../src/runtime/machine/gate.ts";
import { createTestGuest } from "../../src/testing/index.ts";
import { harness } from "./helpers.ts";

const req = (id: string) => ({ id, command: { kind: "shell", script: "sleep 100" } }) as never;

afterEach(() => {
  vi.useRealTimers();
});

/** An inner guest whose pid/exit the test settles by hand; records signals. */
function manualGuest() {
  const signals: { id: string; signal: string }[] = [];
  let resolvePid!: (pid: number) => void;
  let resolveExit!: (exit: GuestExit) => void;
  const guest = {
    handshake: async () => undefined,
    spawn: (request: { id: string }) => ({
      id: request.id,
      pid: new Promise<number>((r) => (resolvePid = r)),
      exit: new Promise<GuestExit>((r) => (resolveExit = r)),
      onOutput: () => () => {},
    }),
    signal: async (id: string, signal: string) => void signals.push({ id, signal }),
    reap: async () => undefined,
    put: async () => undefined,
    onRpc: () => () => {},
    stats: () => ({ frames: 0, noise: 0, running: 0 }),
  } as unknown as Guest;
  return { guest, signals, pid: (n: number) => resolvePid(n), exit: (e: GuestExit) => resolveExit(e) };
}

describe("gate: signal on a sent spawn waits for its PID", () => {
  it("holds the signal until the PID frame arrives", async () => {
    const inner = manualGuest();
    const gate = createGuestGate();
    gate.attach(inner.guest);
    gate.open();
    gate.spawn(req("p1"));
    let sent = false;
    const signalled = gate.signal("p1", "TERM").then(() => (sent = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(sent).toBe(false);
    expect(inner.signals).toEqual([]);
    inner.pid(7);
    await signalled;
    expect(inner.signals).toEqual([{ id: "p1", signal: "TERM" }]);
  });

  it("sends nothing when the process exits before its PID", async () => {
    const inner = manualGuest();
    const gate = createGuestGate();
    gate.attach(inner.guest);
    gate.open();
    gate.spawn(req("p2"));
    const signalled = gate.signal("p2", "TERM");
    inner.exit({ exitCode: 0, signal: null });
    await signalled;
    expect(inner.signals).toEqual([]);
  });

  it("sends anyway after PID_WAIT_MS", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const inner = manualGuest();
    const gate = createGuestGate();
    gate.attach(inner.guest);
    gate.open();
    gate.spawn(req("p3"));
    const signalled = gate.signal("p3", "KILL");
    await vi.advanceTimersByTimeAsync(PID_WAIT_MS - 1);
    expect(inner.signals).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await signalled;
    expect(inner.signals).toEqual([{ id: "p3", signal: "KILL" }]);
  });

  it("STOP on a queued spawn is delivered after its PID; rejects unsupported without signals", async () => {
    const inner = manualGuest();
    const gate = createGuestGate({ caps: () => FULL_CAPS });
    gate.attach(inner.guest);
    gate.spawn(req("q1"));
    await gate.signal("q1", "STOP");
    gate.open();
    expect(inner.signals).toEqual([]);
    inner.pid(9);
    await vi.waitFor(() => expect(inner.signals).toEqual([{ id: "q1", signal: "STOP" }]));

    const noSignals = createGuestGate({ caps: () => ({ ...FULL_CAPS, signals: false }) });
    noSignals.attach(manualGuest().guest);
    noSignals.spawn(req("q2"));
    const error = await noSignals.signal("q2", "STOP").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ControllerError);
    expect((error as ControllerError).code).toBe("unsupported");
  });
});

describe("process: cancel during start (PID not yet arrived)", () => {
  it("terminates the process; no signal reaches the guest before its PID", async () => {
    const guest = createTestGuest({ pidDelayMs: 50 });
    guest.script(script("sleep 100"), { hang: true });
    const h = harness(guest);
    const p = h.runtime.exec("sleep 100", { reject: false });
    await vi.waitFor(() => expect(guest.stats().running).toBe(1));
    expect(p.inspect().detail.pid).toBeNull();
    const cancelled = await p.cancel();
    expect(cancelled.status).toBe("cancelled");
    const result = await p;
    expect(result).toMatchObject({ exitCode: null, signal: "TERM" });
    expect(guest.stats().running).toBe(0);
    expect(guest.signals()).toEqual([{ id: expect.any(String), signal: "TERM" }]);
  });

  it("TestGuest drops a signal that arrives before the PID (what the wait prevents)", async () => {
    const guest = createTestGuest({ pidDelayMs: 50 });
    guest.script(script("sleep 100"), { hang: true });
    const handle = guest.spawn({ id: "raw", command: script("sleep 100") });
    await guest.signal("raw", "TERM");
    expect(guest.signals()).toEqual([{ id: "raw", signal: "TERM", beforePid: true }]);
    expect(guest.stats().running).toBe(1);
    await handle.pid;
    await guest.signal("raw", "TERM");
    expect(await handle.exit).toEqual({ exitCode: null, signal: "TERM" });
  });
});
