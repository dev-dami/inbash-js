// Agent-trust uid pool: a host-side FIFO queue in front of the guest's pool users (ARCHITECTURE.md §11).
import { describe, expect, it } from "vitest";
import { argv } from "../../src/core/command.ts";
import type { Snapshot, Status } from "../../src/core/controller.ts";
import type { RuntimeEvent } from "../../src/core/events.ts";
import type { Guest, SpawnHandle, SpawnRequest } from "../../src/kernel/guest.ts";
import type { Process } from "../../src/runtime/process.ts";
import { createTestGuest, type TestGuest } from "../../src/testing/index.ts";
import { harness } from "./helpers.ts";

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function until(p: Process, status: Status): Promise<Snapshot<"process">> {
  const deadline = process.hrtime.bigint() + 3_000_000_000n;
  while (p.inspect().status !== status && process.hrtime.bigint() < deadline) await tick();
  expect(p.inspect().status).toBe(status);
  return p.inspect();
}

function events(h: ReturnType<typeof harness>): RuntimeEvent[] {
  const out: RuntimeEvent[] = [];
  h.state.events.subscribe((e) => out.push(e), { since: 0 });
  return out;
}

/** A guest with `n` distinct hanging commands `sleep <i>`. */
function hanging(n: number): { guest: TestGuest; cmds: ReturnType<typeof argv>[] } {
  const guest = createTestGuest();
  const cmds = Array.from({ length: n }, (_, i) => argv("sleep", String(i + 1)));
  for (const c of cmds) guest.script(c, { hang: true });
  return { guest, cmds };
}

/** Counts spawns per guest id; optionally fails the first `errs` attempts the way inbashd answers a full pool. */
function counting(guest: TestGuest, errs = 0, quarantined = 2): { guest: Guest; spawns: SpawnRequest[] } {
  const spawns: SpawnRequest[] = [];
  let left = errs;
  const wrapped: Guest = {
    ...guest,
    spawn: (request): SpawnHandle => {
      spawns.push(request);
      if (left > 0) {
        left--;
        const error = new Error(`inbashd: no free user (quarantined ${quarantined})`);
        const pid = Promise.reject<number>(error);
        const exit = Promise.reject<never>(error);
        pid.catch(() => {});
        exit.catch(() => {});
        return { id: request.id, pid, exit, onOutput: () => () => {} };
      }
      return guest.spawn(request);
    },
  };
  return { guest: wrapped, spawns };
}

describe("exec pool: queue", () => {
  it("runs at most `size` agent processes; the rest wait FIFO and stay idle", async () => {
    const { guest, cmds } = hanging(4);
    const c = counting(guest);
    const h = harness(c.guest, { pool: { size: 2 } });
    const ev = events(h);
    const ps = cmds.map((cmd) => h.runtime.exec(cmd, { reject: false }));
    await until(ps[0]!, "running");
    await until(ps[1]!, "running");
    await tick();
    expect(ps[2]!.inspect().status).toBe("idle");
    expect(ps[3]!.inspect().status).toBe("idle");
    expect(c.spawns).toHaveLength(2);

    const queued = ev.filter((e) => e.type === "process.queued");
    expect(queued.map((e) => e.data)).toMatchObject([
      { position: 1, depth: 1, pool: { size: 2, free: 0, quarantined: 0 } },
      { position: 2, depth: 2 },
    ]);

    await ps[0]!.cancel();
    await until(ps[2]!, "running");
    expect(ps[3]!.inspect().status).toBe("idle");
    await ps[1]!.cancel();
    await until(ps[3]!, "running");
    expect(c.spawns.map((s) => s.id)).toEqual(ps.map((p) => (p as unknown as { guestId: string }).guestId));
    const dequeued = ev.filter((e) => e.type === "process.dequeued").map((e) => e.data);
    expect(dequeued).toMatchObject([{ outcome: "acquired" }, { outcome: "acquired" }]);
    expect((dequeued[0] as { waitedMs: number }).waitedMs).toBeGreaterThanOrEqual(0);
    await Promise.all([ps[2]!.cancel(), ps[3]!.cancel()]);
  });

  it("a slot is freed when a process exits on its own", async () => {
    const guest = createTestGuest();
    const a = argv("echo", "a");
    const b = argv("echo", "b");
    guest.script(a, { stdout: "a\n", durationMs: 20 });
    guest.script(b, { stdout: "b\n" });
    const h = harness(guest, { pool: { size: 1 } });
    const pa = h.runtime.exec(a);
    const pb = h.runtime.exec(b);
    expect((await pb).stdout).toBe("b\n");
    expect((await pa).stdout).toBe("a\n");
  });

  it("cancel while queued: cancelled, never spawned, the next waiter still gets the slot", async () => {
    const { guest, cmds } = hanging(3);
    const c = counting(guest);
    const h = harness(c.guest, { pool: { size: 1 } });
    const ev = events(h);
    const [p0, p1, p2] = cmds.map((cmd) => h.runtime.exec(cmd, { reject: false })) as [Process, Process, Process];
    await until(p0, "running");
    await tick();
    expect(p1.inspect().status).toBe("idle");
    await p1.cancel();
    expect(p1.inspect().status).toBe("cancelled");
    await p0.cancel();
    await until(p2, "running");
    expect(c.spawns.map((s) => s.id)).toEqual([p0, p2].map((p) => (p as unknown as { guestId: string }).guestId));
    expect(ev.filter((e) => e.type === "process.dequeued").map((e) => e.data)).toMatchObject([{ outcome: "cancelled" }, { outcome: "acquired" }]);
    await p2.cancel();
  });

  it("queueTimeoutMs: a waiter that never gets a slot fails pool_exhausted", async () => {
    const { guest, cmds } = hanging(2);
    const c = counting(guest);
    const h = harness(c.guest, { pool: { size: 1 } });
    const ev = events(h);
    const p0 = h.runtime.exec(cmds[0]!, { reject: false });
    await until(p0, "running");
    const p1 = h.runtime.exec(cmds[1]!, { reject: false, queueTimeoutMs: 40 });
    await until(p1, "failed");
    expect(p1.inspect().error).toMatchObject({ code: "pool_exhausted" });
    expect(c.spawns).toHaveLength(1);
    expect(ev.filter((e) => e.type === "process.dequeued").map((e) => e.data)).toMatchObject([{ outcome: "timeout" }]);
    await p0.cancel();
  });

  it("app trust bypasses the pool", async () => {
    const { guest, cmds } = hanging(3);
    const c = counting(guest);
    const h = harness(c.guest, { pool: { size: 1 } });
    const ev = events(h);
    const agent = h.runtime.exec(cmds[0]!, { reject: false });
    await until(agent, "running");
    const apps = [h.runtime.exec(cmds[1]!, { trust: "app", reject: false }), h.runtime.exec(cmds[2]!, { trust: "app", reject: false })];
    await until(apps[0]!, "running");
    await until(apps[1]!, "running");
    expect(ev.filter((e) => e.type === "process.queued")).toHaveLength(0);
    await Promise.all([agent.cancel(), ...apps.map((a) => a.cancel())]);
  });

  it("setPool grows the pool and wakes waiters", async () => {
    const { guest, cmds } = hanging(2);
    const h = harness(guest, { pool: { size: 1 } });
    const p0 = h.runtime.exec(cmds[0]!, { reject: false });
    const p1 = h.runtime.exec(cmds[1]!, { reject: false });
    await until(p0, "running");
    await tick();
    expect(p1.inspect().status).toBe("idle");
    expect(h.runtime.setPool(2)).toMatchObject({ size: 2 });
    await until(p1, "running");
    await Promise.all([p0.cancel(), p1.cancel()]);
  });
});

describe("exec pool: guest ERR retry", () => {
  it("'no free user (quarantined N)' requeues the run and retries until it starts", async () => {
    const guest = createTestGuest();
    const cmd = argv("echo", "hi");
    guest.script(cmd, { stdout: "hi\n" });
    const c = counting(guest, 2, 3);
    const h = harness(c.guest, { pool: { size: 4, retryMs: 5 } });
    const seen: { size: number; free: number; quarantined: number }[] = [];
    h.runtime.onPool((info) => seen.push(info));
    const result = await h.runtime.exec(cmd);
    expect(result.stdout).toBe("hi\n");
    expect(c.spawns).toHaveLength(3);
    expect(new Set(c.spawns.map((s) => s.id)).size).toBe(1);
    expect(seen.at(-1)).toMatchObject({ size: 4, quarantined: 3 });
  });

  it("an ERR retried past queueTimeoutMs fails pool_exhausted", async () => {
    const guest = createTestGuest();
    const cmd = argv("echo", "hi");
    guest.script(cmd, { stdout: "hi\n" });
    const c = counting(guest, 1000, 1);
    const h = harness(c.guest, { pool: { size: 1, retryMs: 5 } });
    const p = h.runtime.exec(cmd, { reject: false, queueTimeoutMs: 60 });
    await until(p, "failed");
    expect(p.inspect().error).toMatchObject({ code: "pool_exhausted" });
    expect(c.spawns.length).toBeGreaterThan(1);
    expect(h.runtime.pool().free).toBe(0);
  });

  it("other guest errors are not retried", async () => {
    const guest = createTestGuest();
    const cmd = argv("echo", "hi");
    const spawns: string[] = [];
    const wrapped: Guest = {
      ...guest,
      spawn: (request) => {
        spawns.push(request.id);
        const error = new Error("inbashd: cannot make channel");
        const pid = Promise.reject<number>(error);
        const exit = Promise.reject<never>(error);
        pid.catch(() => {});
        exit.catch(() => {});
        return { id: request.id, pid, exit, onOutput: () => () => {} };
      },
    };
    const h = harness(wrapped, { pool: { size: 2, retryMs: 5 } });
    const p = h.runtime.exec(cmd, { reject: false });
    await until(p, "failed");
    expect(spawns).toHaveLength(1);
    expect(h.runtime.pool().free).toBe(2);
  });
});
