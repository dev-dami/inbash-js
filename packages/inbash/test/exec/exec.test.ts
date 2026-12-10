// Controller unit tests for runtime.exec over the TestGuest double.
import { afterEach, describe, expect, it, vi } from "vitest";
import { sh, script, toCommand } from "../../src/core/command.ts";
import type { Snapshot, Status } from "../../src/core/controller.ts";
import type { RuntimeEvent } from "../../src/core/events.ts";
import { envelope } from "../../src/core/ops.ts";
import type { Guest, GuestRpc, SpawnHandle } from "../../src/kernel/guest.ts";
import { ExecError, type Process } from "../../src/runtime/process.ts";
import { createTestGuest, type TestGuest } from "../../src/testing/index.ts";
import { harness } from "./helpers.ts";

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function until(p: Process, status: Status): Promise<Snapshot<"process">> {
  // Bounded by wall time, not tick count: the TestGuest exits on a real setTimeout(0), which a fast burst of setImmediate ticks can outrun.
  const deadline = process.hrtime.bigint() + 2_000_000_000n;
  while (p.inspect().status !== status && process.hrtime.bigint() < deadline) await tick();
  expect(p.inspect().status).toBe(status);
  return p.inspect();
}

function events(h: ReturnType<typeof harness>): RuntimeEvent[] {
  const out: RuntimeEvent[] = [];
  h.state.events.subscribe((e) => out.push(e), { since: 0 });
  return out;
}

/** The TestGuest, but TERM is ignored (a process that traps TERM). Everything else is the double. */
function trapsTerm(guest: TestGuest): TestGuest {
  const seen: { id: string; signal: string }[] = [];
  return {
    ...guest,
    signal: async (id, signal) => {
      if (signal === "TERM") {
        seen.push({ id, signal });
        return;
      }
      seen.push({ id, signal });
      return guest.signal(id, signal);
    },
    signals: () => seen as never,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("exec: thenable result", () => {
  it("await runtime.exec(string) resolves the ExecResult on exit 0", async () => {
    const guest = createTestGuest();
    guest.script(toCommand("apk add curl jq sqlite"), { stdout: "OK: 3 packages\n" });
    const h = harness(guest);
    const result = await h.runtime.exec("apk add curl jq sqlite");
    expect(result).toMatchObject({ exitCode: 0, signal: null, stdout: "OK: 3 packages\n", stderr: "", truncated: false });
    const [p] = h.runtime.exec.list();
    expect(p!.inspect()).toMatchObject({ status: "succeeded", label: "apk add curl jq sqlite", error: null });
    expect(p!.inspect().detail).toMatchObject({ exitCode: 0, signal: null, stdoutBytes: 15, pid: 100 });
  });

  it("the sh tag works and `const { stdout } = await p` destructures", async () => {
    const guest = createTestGuest();
    const filter = ".items[] | select(.x > 1)";
    const cmd = sh`jq -c ${filter} /data/f.json`;
    guest.script(cmd, { stdout: '{"x":2}\n' });
    const h = harness(guest);
    const p = h.runtime.exec(cmd);
    const { stdout } = await p;
    expect(stdout).toBe('{"x":2}\n');
  });

  it("rejects with ExecError carrying the result on non-zero exit", async () => {
    const guest = createTestGuest();
    guest.script(script("exit 3"), { stderr: "boom\n", exitCode: 3 });
    const h = harness(guest);
    const p = h.runtime.exec("exit 3");
    const error: unknown = await p.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ExecError);
    const e = error as ExecError;
    expect(e.id).toBe(p.id);
    expect(e.result).toMatchObject({ exitCode: 3, signal: null, stderr: "boom\n" });
    expect(p.inspect()).toMatchObject({ status: "failed", error: { code: "exit" } });
  });

  it("reject:false resolves on non-zero exit", async () => {
    const guest = createTestGuest();
    guest.script(script("exit 3"), { exitCode: 3 });
    const h = harness(guest);
    const p = h.runtime.exec("exit 3", { reject: false });
    await expect(p).resolves.toMatchObject({ exitCode: 3, signal: null });
    expect(p.inspect().status).toBe("failed");
  });

  it("an un-awaited failing process does not raise an unhandled rejection", async () => {
    const guest = createTestGuest();
    const h = harness(guest);
    const p = h.runtime.exec("nope");
    await until(p, "failed");
    expect(p.inspect().detail.exitCode).toBe(127);
  });

  it("maxBuffer truncates the result, events still carry everything", async () => {
    const guest = createTestGuest();
    guest.script(script("big"), { stdout: "0123456789" });
    const h = harness(guest);
    const log = events(h);
    const result = await h.runtime.exec("big", { maxBuffer: 4 });
    expect(result).toMatchObject({ stdout: "0123", truncated: true });
    const out = log.filter((e) => e.type === "process.output");
    expect(out.map((e) => (e.data as { text: string }).text).join("")).toBe("0123456789");
  });
});

describe("exec: verbs map to signals", () => {
  it("pause = STOP, resume = CONT, cancel = TERM -> cancelled", async () => {
    const guest = createTestGuest();
    guest.script(script("sleep 100"), { hang: true });
    const h = harness(guest);
    const p = h.runtime.exec("sleep 100", { reject: false });
    await until(p, "running");
    expect((await p.pause()).status).toBe("paused");
    expect((await p.resume()).status).toBe("running");
    expect((await p.cancel()).status).toBe("cancelled");
    const result = await p;
    expect(result).toMatchObject({ exitCode: null, signal: "TERM" });
    expect(guest.signals().map((s) => s.signal)).toEqual(["STOP", "CONT", "TERM"]);
    expect(p.inspect()).toMatchObject({ status: "cancelled", detail: { signal: "TERM", exitCode: null } });
  });

  it("cancel rejects the awaited result with ExecError (signal TERM)", async () => {
    const guest = createTestGuest();
    guest.script(script("sleep 100"), { hang: true });
    const h = harness(guest);
    const p = h.runtime.exec("sleep 100");
    await until(p, "running");
    await p.cancel();
    await expect(p).rejects.toMatchObject({ result: { signal: "TERM" } });
  });

  it("SIGKILL after graceMs when TERM is ignored (fake timers)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const guest = trapsTerm(createTestGuest());
    guest.script(script("trap '' TERM; sleep 100"), { hang: true });
    const h = harness(guest);
    const p = h.runtime.exec("trap '' TERM; sleep 100", { reject: false, graceMs: 500 });
    await vi.advanceTimersByTimeAsync(0);
    expect(p.inspect().status).toBe("running");
    await p.pause();
    expect((await p.cancel()).status).toBe("cancelled");
    expect(guest.signals().map((s) => s.signal)).toEqual(["STOP", "TERM", "CONT"]);
    await vi.advanceTimersByTimeAsync(499);
    expect(guest.signals().map((s) => s.signal)).toEqual(["STOP", "TERM", "CONT"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(guest.signals().map((s) => s.signal)).toEqual(["STOP", "TERM", "CONT", "KILL"]);
    expect(await p).toMatchObject({ signal: "KILL", exitCode: null });
    expect(p.inspect()).toMatchObject({ status: "cancelled", detail: { signal: "KILL" } });
  });

  it("graceMs defaults to 2000", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const guest = trapsTerm(createTestGuest());
    guest.script(script("stubborn"), { hang: true });
    const h = harness(guest);
    const p = h.runtime.exec("stubborn", { reject: false });
    await vi.advanceTimersByTimeAsync(0);
    await p.cancel();
    await vi.advanceTimersByTimeAsync(1999);
    expect(guest.signals().map((s) => s.signal)).toEqual(["TERM"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(guest.signals().map((s) => s.signal)).toEqual(["TERM", "KILL"]);
    await p;
  });

  it("cancel during spawn preempts start and kills the spawned process", async () => {
    const guest = createTestGuest();
    guest.script(script("sleep 100"), { hang: true });
    const h = harness(guest);
    const log = events(h);
    const p = h.runtime.exec("sleep 100", { reject: false });
    const snap = await p.cancel();
    expect(snap.status).toBe("cancelled");
    const transitions = log.filter((e) => e.type === "controller.transition" && e.source === p.id).map((e) => (e.data as { to: string }).to);
    expect(transitions).toEqual(["cancelled"]);
    expect(guest.signals()).toEqual([{ id: p.id.slice("process:".length), signal: "TERM" }]);
    expect(await p).toMatchObject({ signal: "TERM" });
  });

  it("cancel of an idle (start:false) process settles without spawning", async () => {
    const guest = createTestGuest();
    const h = harness(guest);
    const p = h.runtime.exec("never", { start: false, reject: false });
    await tick();
    expect(p.inspect().status).toBe("idle");
    await p.cancel();
    expect(await p).toMatchObject({ exitCode: null, signal: null });
    expect(guest.signals()).toEqual([]);
  });

  it("start:false then start() spawns", async () => {
    const guest = createTestGuest();
    guest.script(script("echo later"), { stdout: "later\n" });
    const h = harness(guest);
    const p = h.runtime.exec("echo later", { start: false });
    await tick();
    expect(p.inspect().status).toBe("idle");
    await p.start();
    expect((await p).stdout).toBe("later\n");
  });

  it("signal() sends any signal and records process.signalled", async () => {
    const guest = createTestGuest();
    guest.script(script("sleep 100"), { hang: true });
    const h = harness(guest);
    const log = events(h);
    const p = h.runtime.exec("sleep 100", { reject: false });
    await until(p, "running");
    await p.signal("INT");
    expect(await p).toMatchObject({ signal: "INT" });
    expect(p.inspect().status).toBe("failed");
    expect(log.some((e) => e.type === "process.signalled" && e.source === p.id)).toBe(true);
  });

  it("timeoutMs kills the process and fails it with code timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const guest = createTestGuest();
    guest.script(script("sleep 100"), { hang: true });
    const h = harness(guest);
    const p = h.runtime.exec("sleep 100", { reject: false, timeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(999);
    expect(p.inspect().status).toBe("running");
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toMatchObject({ signal: "TERM" });
    expect(p.inspect()).toMatchObject({ status: "failed", error: { code: "timeout" } });
  });
});

describe("exec: events and dispatch", () => {
  it("every exec is an op: op.dispatched carries the command; seq is gap-free and ordered", async () => {
    const guest = createTestGuest();
    guest.script(script("both"), { stdout: "out\n", stderr: "err\n" });
    const h = harness(guest);
    const log = events(h);
    const p = h.runtime.exec("both");
    const seen: [string, string][] = [];
    p.output((stream, text) => seen.push([stream, text]));
    await p;
    expect(log.map((e) => e.seq)).toEqual(log.map((_, i) => i + 1));
    const dispatched = log.find((e) => e.type === "op.dispatched");
    expect(dispatched?.data).toMatchObject({ envelope: { origin: "local", op: { op: "exec", spec: { command: toCommand("both") } } } });
    const mine = log.filter((e) => e.source === p.id).map((e) => e.type);
    expect(mine).toEqual([
      "controller.registered",
      "process.spawned",
      "controller.transition",
      "process.output",
      "process.output",
      "process.exited",
      "controller.transition",
    ]);
    const outputs = log.filter((e) => e.type === "process.output").map((e) => e.data);
    expect(outputs).toEqual([
      { stream: "stdout", text: "out\n", offset: 0 },
      { stream: "stderr", text: "err\n", offset: 0 },
    ]);
    expect(seen).toEqual([
      ["stdout", "out\n"],
      ["stderr", "err\n"],
    ]);
    expect(p.inspect().seq).toBe(log.at(-1)!.seq);
  });

  it("a rejected op fails the process instead of hanging", async () => {
    const guest = createTestGuest();
    const h = harness(guest);
    const p = h.runtime.exec("echo", { timeoutMs: -1, reject: false });
    expect(await p).toMatchObject({ exitCode: null, signal: null });
    expect(p.inspect()).toMatchObject({ status: "failed", error: { code: "bad-shape" } });
  });

  it("parent via options: cancel of the parent cascades to the child", async () => {
    const guest = createTestGuest();
    guest.script(script("parent"), { hang: true });
    guest.script(script("child"), { hang: true });
    const h = harness(guest);
    const parent = h.runtime.exec("parent", { reject: false });
    const child = h.runtime.exec("child", { parent: parent.id, reject: false });
    await until(child, "running");
    expect(child.inspect().parent).toBe(parent.id);
    await parent.cancel();
    expect(child.inspect().status).toBe("cancelled");
  });

  it("exec.get / list / observe", async () => {
    const guest = createTestGuest();
    guest.script(script("a"), {});
    const h = harness(guest);
    const lists: (readonly Snapshot<"process">[])[] = [];
    const off = h.runtime.exec.observe((l) => lists.push(l));
    const p = h.runtime.exec("a");
    await p;
    off();
    expect(h.runtime.exec.get(p.id)).toBe(p);
    expect(h.runtime.exec.list()).toEqual([p]);
    expect(lists.at(-1)!.map((s) => s.status)).toEqual(["succeeded"]);
    expect(lists.length).toBeGreaterThan(2);
  });
});

describe("exec: guest RPC routing", () => {
  it("routes RPC frames to the injected router with the calling process id", async () => {
    const guest = createTestGuest();
    const calls: [string | null, GuestRpc][] = [];
    harness(guest, {
      rpc: async (processId, request) => {
        calls.push([processId, request]);
        return { ok: true, value: "v1" };
      },
    });
    const rpc: GuestRpc = { call: "store.get", ns: "flights", key: "k" };
    expect(await guest.rpc({ from: "abc123", rpc })).toEqual({ ok: true, value: "v1" });
    expect(await guest.rpc({ from: null, rpc })).toEqual({ ok: true, value: "v1" });
    expect(calls).toEqual([
      ["process:abc123", rpc],
      [null, rpc],
    ]);
  });

  it("a throwing router answers ok:false; no router answers no-handler", async () => {
    const guest = createTestGuest();
    harness(guest, {
      rpc: async () => {
        throw Object.assign(new Error("denied"), { code: "policy" });
      },
    });
    expect(await guest.rpc({ from: "x", rpc: { call: "store.list", ns: "n" } })).toEqual({ ok: false, code: "policy", message: "denied" });
    const bare = createTestGuest();
    harness(bare);
    expect(await bare.rpc({ from: "x", rpc: { call: "store.list", ns: "n" } })).toMatchObject({ ok: false, code: "no-handler" });
  });
});

describe("exec: trust and the spawn table (SEC-b)", () => {
  it("exec defaults to trust agent; { trust: 'app' } opts in to root", async () => {
    const guest = createTestGuest();
    const spawn = vi.spyOn(guest, "spawn");
    const h = harness(guest);
    await h.runtime.exec("true", { reject: false });
    await h.runtime.exec("true", { trust: "app", reject: false });
    expect(spawn.mock.calls.map(([r]) => r.trust)).toEqual(["agent", "app"]);
  });

  it("an RPCA call gets trust and grants from the host spawn table by run id, never from the frame", async () => {
    const guest = createTestGuest();
    const callers: unknown[] = [];
    const h = harness(guest, {
      rpc: async (_processId, _request, caller) => {
        callers.push(caller);
        return { ok: true, value: null };
      },
    });
    const agent = h.runtime.exec("sleep 9", { start: false, grants: { store: ["flights"] } });
    const app = h.runtime.exec("sleep 9", { start: false, trust: "app" });
    const gid = agent.id.slice("process:".length);
    const rpc: GuestRpc = { call: "store.get", ns: "flights", key: "k" };
    await guest.rpc({ from: gid, run: gid, rpc });
    // An unknown run id is an agent with nothing granted.
    await guest.rpc({ from: "zzz", run: "zzz", rpc });
    // The root queue (RPCQ) is root: app trust, whatever `from` claims.
    await guest.rpc({ from: gid, rpc });
    await guest.rpc({ from: app.id.slice("process:".length), rpc });
    expect(callers).toEqual([
      { processId: agent.id, trust: "agent", grants: { store: ["flights"] } },
      { processId: "process:zzz", trust: "agent", grants: {} },
      { processId: agent.id, trust: "app", grants: {} },
      { processId: app.id, trust: "app", grants: {} },
    ]);
    await agent.cancel();
    await app.cancel();
  });

  it("grants are copied and frozen at exec(): mutating the caller's object cannot widen a live run (SEC-b F3)", async () => {
    const guest = createTestGuest();
    const callers: { grants: { store?: readonly string[] } }[] = [];
    const h = harness(guest, {
      rpc: async (_p, _r, caller) => {
        callers.push(caller as never);
        return { ok: true, value: null };
      },
    });
    const grants = { store: ["a"] as string[], net: [] as string[] };
    const run = h.runtime.exec("sleep 9", { start: false, grants });
    grants.store.push("secrets");
    grants.net.push("https://evil.example");
    (grants as { rate?: number }).rate = 1_000;
    const gid = run.id.slice("process:".length);
    await guest.rpc({ from: gid, run: gid, rpc: { call: "store.list", ns: "secrets" } });
    expect(callers[0]!.grants).toEqual({ store: ["a"], net: [] });
    expect(Object.isFrozen(callers[0]!.grants)).toBe(true);
    expect(Object.isFrozen(callers[0]!.grants.store)).toBe(true);
    await run.cancel();
  });

  it("grants naming a reserved `__` store namespace are rejected at exec()", () => {
    const h = harness(createTestGuest());
    expect(() => h.runtime.exec("sleep 9", { start: false, grants: { store: ["__net"] } })).toThrow(/reserved/);
    expect(() => h.runtime.exec("sleep 9", { start: false, grants: { store: ["__outbox"] } })).toThrow(/reserved/);
  });

  it("a settled run leaves the spawn table: its run id no longer carries its grants", async () => {
    const guest = createTestGuest();
    const callers: unknown[] = [];
    const h = harness(guest, {
      rpc: async (_p, _r, caller) => {
        callers.push(caller);
        return { ok: true, value: null };
      },
    });
    const p = h.runtime.exec("true", { grants: { store: ["a"] }, reject: false });
    await p;
    const gid = p.id.slice("process:".length);
    await guest.rpc({ from: gid, run: gid, rpc: { call: "store.list", ns: "a" } });
    expect(callers).toEqual([{ processId: p.id, trust: "agent", grants: {} }]);
  });
});

describe("exec: machine down", () => {
  it("reap settles running, paused and idle processes as failed KILL machine-down", async () => {
    const guest = createTestGuest();
    guest.script(script("run"), { hang: true });
    guest.script(script("stop"), { hang: true });
    const h = harness(guest);
    const running = h.runtime.exec("run");
    const paused = h.runtime.exec("stop");
    const idle = h.runtime.exec("idle", { start: false });
    await until(running, "running");
    await until(paused, "running");
    await paused.pause();
    await h.runtime.reap();
    for (const p of [running, paused, idle]) {
      expect(p.inspect()).toMatchObject({ status: "failed", error: { code: "machine-down" }, detail: { signal: "KILL" } });
      await expect(p).rejects.toMatchObject({ result: { signal: "KILL", exitCode: null } });
    }
  });

  it("reap does not latch machine-down: exec() after reap() spawns and succeeds (exec-real afterEach)", async () => {
    const guest = createTestGuest();
    guest.script(script("again"), { stdout: "ok" });
    const h = harness(guest);
    await h.runtime.reap();
    expect((await h.runtime.exec("again")).stdout).toBe("ok");
  });

  it("machineDown (restore, no guest exit ever arrives) settles in-flight processes; later exits are ignored", async () => {
    const guest = createTestGuest();
    guest.script(script("lost"), { hang: true });
    const h = harness(guest);
    const p = h.runtime.exec("lost", { reject: false });
    await until(p, "running");
    h.runtime.machineDown();
    expect(await p).toMatchObject({ signal: "KILL", exitCode: null });
    expect(p.inspect()).toMatchObject({ status: "failed", error: { code: "machine-down" } });
    const rev = p.inspect().rev;
    await guest.reap();
    await tick();
    expect(p.inspect().rev).toBe(rev);
  });
});

/** A guest whose spawned processes emit the given raw byte chunks on stdout, then exit 0. */
function chunkedGuest(chunks: readonly Uint8Array[]): TestGuest {
  const base = createTestGuest();
  return {
    ...base,
    spawn: (request: Parameters<Guest["spawn"]>[0]) => {
      const real = base.spawn(request);
      const listeners = new Set<(stream: "stdout" | "stderr", bytes: Uint8Array, offset: number) => void>();
      const handle: SpawnHandle = {
        id: real.id,
        pid: real.pid,
        exit: real.exit.then(async (exit) => {
          for (const chunk of chunks) for (const l of listeners) l("stdout", chunk, 0);
          return exit;
        }),
        onOutput: (l) => {
          listeners.add(l);
          return () => listeners.delete(l);
        },
      };
      return handle;
    },
  };
}

describe("exec: hardening", () => {
  it("a throwing output listener does not stop later listeners or the result settling", async () => {
    const guest = createTestGuest();
    guest.script(script("talk"), { stdout: "hi\n" });
    const h = harness(guest);
    const g = globalThis as { reportError?: ((e: unknown) => void) | undefined };
    const original = g.reportError;
    const reported = vi.fn();
    g.reportError = reported;
    const p = h.runtime.exec("talk");
    const seen: string[] = [];
    p.output(() => {
      throw new Error("listener boom");
    });
    p.output((_s, text) => seen.push(text));
    expect(await p).toMatchObject({ stdout: "hi\n", exitCode: 0 });
    expect(seen).toEqual(["hi\n"]);
    expect(p.inspect().status).toBe("succeeded");
    expect(reported).toHaveBeenCalled();
    g.reportError = original;
  });

  it("dispatching the same envelope twice spawns once (dispatch dedupes by id)", async () => {
    const guest = createTestGuest();
    guest.script(script("once"), { stdout: "x" });
    const spawn = vi.spyOn(guest, "spawn");
    const h = harness(guest);
    const env = envelope({ op: "exec", spec: { command: toCommand("once") } });
    const [a, b] = await Promise.all([h.dispatch(env), h.dispatch(env)]);
    expect(a).toBe(b);
    await h.dispatch(env);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(h.runtime.exec.list()).toHaveLength(1);
  });

  it("a process that exits 0 after timeoutMs is still failed with code timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const guest = trapsTerm(createTestGuest());
    guest.script(script("slow"), { durationMs: 1500, exitCode: 0 });
    const h = harness(guest);
    const p = h.runtime.exec("slow", { reject: false, timeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(1600);
    expect(await p).toMatchObject({ exitCode: 0, signal: null });
    expect(p.inspect()).toMatchObject({ status: "failed", error: { code: "timeout" } });
  });

  it("decodes a multi-byte UTF-8 char split across two chunks", async () => {
    const bytes = new TextEncoder().encode("a€b"); // € = E2 82 AC
    const guest = chunkedGuest([bytes.slice(0, 2), bytes.slice(2)]);
    guest.script(script("utf"), {});
    const h = harness(guest);
    const log = events(h);
    const result = await h.runtime.exec("utf");
    expect(result.stdout).toBe("a€b");
    const out = log.filter((e) => e.type === "process.output").map((e) => (e.data as { text: string }).text);
    expect(out.join("")).toBe("a€b");
    expect(out.join("")).not.toContain("\uFFFD");
  });

  it("maxBuffer cuts at a UTF-8 character boundary (no U+FFFD)", async () => {
    const guest = createTestGuest();
    guest.script(script("euro"), { stdout: "a€€" });
    const h = harness(guest);
    const result = await h.runtime.exec("euro", { maxBuffer: 3 }); // cuts inside the first euro
    expect(result).toMatchObject({ stdout: "a", truncated: true });
    const cross = chunkedGuest([new TextEncoder().encode("a€"), new TextEncoder().encode("€")]);
    cross.script(script("euro2"), {});
    const h2 = harness(cross);
    expect((await h2.runtime.exec("euro2", { maxBuffer: 5 })).stdout).toBe("a€");
  });

  it("exec() after machineDown() fails at once with machine-down; machineUp() re-enables", async () => {
    const guest = createTestGuest();
    guest.script(script("late"), { stdout: "ok" });
    const spawn = vi.spyOn(guest, "spawn");
    const h = harness(guest);
    h.runtime.machineDown();
    const p = h.runtime.exec("late");
    expect(p.inspect()).toMatchObject({ status: "failed", error: { name: "ControllerError", code: "machine-down" } });
    await expect(p).rejects.toBeInstanceOf(ExecError);
    expect(spawn).not.toHaveBeenCalled();
    h.runtime.machineUp();
    expect((await h.runtime.exec("late")).stdout).toBe("ok");
  });

  it("keeps only the most recent 200 terminal processes in the registry", async () => {
    const guest = createTestGuest();
    guest.script(script("n"), { stdout: "" });
    const h = harness(guest);
    const ids: string[] = [];
    for (let i = 0; i < 230; i++) {
      const p = h.runtime.exec("n", { reject: false });
      await p;
      ids.push(p.id);
    }
    expect(h.runtime.exec.list().length).toBeLessThanOrEqual(200);
    expect(h.runtime.exec.get(ids[0] as never)).toBeUndefined();
    expect(h.runtime.exec.get(ids[229] as never)).toBeDefined();
  });
});
