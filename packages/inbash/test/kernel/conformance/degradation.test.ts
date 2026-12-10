// Degradation: for every capability an adapter declares false, the matching verb rejects
// ControllerError("unsupported") and the controller caps derived from it show false.
// No v86 here: testAdapter(caps) is a TestGuest behind the KernelAdapter interface.
import { describe, expect, it } from "vitest";
import { argv, script } from "../../../src/core/command.ts";
import { ControllerError } from "../../../src/core/controller.ts";
import { createState } from "../../../src/core/state.ts";
import { bootSession, processCaps, FULL_CAPS, V86_CAPS } from "../../../src/kernel/adapter.ts";
import { PROCESS_CAPS, ProcessController } from "../../../src/runtime/exec/process.ts";
import { testAdapter, TEST_BOOT } from "../../../src/testing/index.ts";

const unsupported = (e: unknown): boolean => e instanceof ControllerError && e.code === "unsupported";

async function rejectsUnsupported(p: Promise<unknown>): Promise<void> {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(unsupported(error), `expected ControllerError("unsupported"), got ${String(error)}`).toBe(true);
}

function throwsUnsupported(fn: () => unknown): void {
  let error: unknown = null;
  try {
    fn();
  } catch (e) {
    error = e;
  }
  expect(unsupported(error), `expected ControllerError("unsupported"), got ${String(error)}`).toBe(true);
}

describe("controller caps from adapter caps", () => {
  it("full caps map to today's PROCESS_CAPS; V86_CAPS keeps pause/resume", () => {
    expect(processCaps(FULL_CAPS)).toEqual(PROCESS_CAPS);
    expect(processCaps(V86_CAPS)).toEqual(PROCESS_CAPS);
  });
});

describe("degradation: signals false", () => {
  it("process caps show pause/resume false; STOP/CONT reject unsupported; TERM still cancels", async () => {
    const adapter = testAdapter({ signals: false });
    expect(adapter.caps.signals).toBe(false);
    const caps = processCaps(adapter.caps);
    expect(caps.pause).toBe(false);
    expect(caps.resume).toBe(false);
    expect(caps.cancel).toBe(PROCESS_CAPS.cancel);

    adapter.script(argv("sleep", "30"), { hang: true });
    const { guest } = await adapter.boot(TEST_BOOT);
    await rejectsUnsupported(guest.signal("p0", "STOP"));
    await rejectsUnsupported(guest.signal("p0", "CONT"));

    // A real ProcessController over the gated guest: pause rejects unsupported, cancel works.
    const process = new ProcessController({ state: createState(), guest, now: Date.now }, { guestId: "p1", command: argv("sleep", "30") });
    await process.start();
    await rejectsUnsupported(process.pause());
    expect(process.inspect().status).toBe("running");
    const done = await process.cancel();
    expect(done.status).toBe("cancelled");
    await adapter.destroy();
  });
});

describe("degradation: snapshots false", () => {
  it("save and restore reject unsupported; bootSession skips the snapshot path and cold boots", async () => {
    const adapter = testAdapter({ snapshots: false });
    await rejectsUnsupported(adapter.restore({ ...TEST_BOOT, state: new ArrayBuffer(8) }));
    const session = await bootSession(adapter, { ...TEST_BOOT, state: new ArrayBuffer(8) });
    expect(session.handshake.via).toBe("cold");
    await rejectsUnsupported(adapter.save());
    expect(adapter.calls().restore).toBe(1); // only the direct call above; bootSession never tried
    await adapter.destroy();
  });

  it("with snapshots, bootSession restores from state", async () => {
    const a = testAdapter();
    await a.boot(TEST_BOOT);
    const state = await a.save();
    await a.destroy();
    const b = testAdapter();
    const session = await bootSession(b, { ...TEST_BOOT, state });
    expect(session.handshake.via).toBe("restored");
    await b.destroy();
  });
});

describe("degradation: posix false", () => {
  it("script commands reject unsupported at spawn; argv commands run", async () => {
    const adapter = testAdapter({ posix: false });
    adapter.script(argv("echo", "hi"), { stdout: "hi\n" });
    const { guest } = await adapter.boot(TEST_BOOT);
    throwsUnsupported(() => guest.spawn({ id: "s1", command: script("echo hi | wc -c") }));
    expect(await guest.spawn({ id: "a1", command: argv("echo", "hi") }).exit).toEqual({ exitCode: 0, signal: null });
    await adapter.destroy();
  });
});

describe("degradation: processes false", () => {
  it("a second concurrent spawn rejects unsupported; after the first exits, spawning works again", async () => {
    const adapter = testAdapter({ processes: false });
    adapter.script(argv("sleep", "30"), { hang: true });
    const { guest } = await adapter.boot(TEST_BOOT);
    const first = guest.spawn({ id: "one", command: argv("sleep", "30") });
    throwsUnsupported(() => guest.spawn({ id: "two", command: argv("sleep", "30") }));
    await guest.signal("one", "KILL");
    expect(await first.exit).toEqual({ exitCode: null, signal: "KILL" });
    const third = guest.spawn({ id: "three", command: argv("true") });
    expect((await third.exit).signal).toBe(null);
    await adapter.destroy();
  });
});

describe("degradation: users false", () => {
  it("agent-trust spawn rejects unsupported; app trust runs", async () => {
    const adapter = testAdapter({ users: false });
    adapter.script(argv("true"), {});
    const { guest } = await adapter.boot(TEST_BOOT);
    throwsUnsupported(() => guest.spawn({ id: "ag", command: argv("true"), trust: "agent" }));
    expect((await guest.spawn({ id: "ap", command: argv("true"), trust: "app" }).exit).signal).toBe(null);
    await adapter.destroy();
  });
});

describe("degradation: bulk false", () => {
  it("the session has no bulk channel; with bulk it has one", async () => {
    const off = testAdapter({ bulk: false });
    expect((await off.boot(TEST_BOOT)).bulk).toBeUndefined();
    const on = testAdapter({ bulk: true });
    expect((await on.boot(TEST_BOOT)).bulk).toBeDefined();
  });
});

describe("degradation: networking", () => {
  it("booting with a NIC mode the adapter does not declare rejects unsupported", async () => {
    const adapter = testAdapter({ networking: ["gateway"] });
    await rejectsUnsupported(adapter.boot({ ...TEST_BOOT, network: { mode: "fetch" } }));
    await expect(adapter.boot(TEST_BOOT)).resolves.toBeDefined();
  });
});

describe("degradation: users false", () => {
  it("caps show users false (trust:\"agent\" has no spawn field until card SEC; it will reject unsupported then)", () => {
    expect(testAdapter({ users: false }).caps.users).toBe(false);
  });
});
