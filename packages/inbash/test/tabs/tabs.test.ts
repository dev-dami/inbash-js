/**
 * tabs: "leader": two runtimes of one scope share a fake lock and channel.
 */
import { afterEach, describe, expect, it } from "vitest";
import { boot, create } from "../../src/runtime/boot.ts";
import type { Runtime } from "../../src/runtime/assemble/types.ts";
import type { RuntimeEvent } from "../../src/core/events.ts";
import { sh } from "../../src/core/command.ts";
import { createTestGuest, type TestGuest } from "../../src/testing/index.ts";
import { fakeTabsEnv } from "./fakes.ts";

const open: Runtime[] = [];
afterEach(async () => {
  for (const r of open.splice(0)) await r.shutdown().catch(() => undefined);
});
const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (fn: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("until: timed out");
    await tick(5);
  }
};

async function pair(script?: (g: TestGuest) => void) {
  const tabsEnv = fakeTabsEnv();
  const guest = createTestGuest();
  script?.(guest);
  const a = await boot({ kernel: { guest }, tabs: "leader", tabsEnv, scope: "t" });
  open.push(a);
  const b = await boot({ kernel: { guest: createTestGuest() }, tabs: "leader", tabsEnv, scope: "t" });
  open.push(b);
  return { a, b, guest };
}

describe("tabs: leader", () => {
  it("(a) a follower runs exec and store through the leader", async () => {
    const cmd = sh`echo hi`;
    const { a, b } = await pair((g) => g.script(cmd, { stdout: "hi\n" }));
    expect([a.role, b.role]).toEqual(["leader", "follower"]);
    const result = await b.exec(cmd);
    expect(result.stdout).toBe("hi\n");
    await b.store("k").set("x", { n: 1 });
    expect(await b.store("k").get("x")).toEqual({ n: 1 });
    expect(await a.store("k").get("x")).toEqual({ n: 1 });
  });

  it("(b) a follower observes the leader's events in seq order", async () => {
    const { a, b } = await pair();
    const seen: RuntimeEvent[] = [];
    b.events.subscribe((e) => seen.push(e));
    await a.store("k").set("a", 1);
    await a.store("k").set("b", 2);
    await until(() => seen.filter((e) => e.type === "store.written").length >= 2);
    const seqs = seen.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(Math.max(...seqs)).toBeLessThanOrEqual(a.events.seq());
  });

  it("(c) when the leader shuts down the follower is promoted above the old max", async () => {
    const { a, b } = await pair();
    await a.store("k").set("a", 1);
    await until(() => b.events.seq() >= a.events.seq());
    const max = a.events.seq();
    await a.shutdown();
    await until(() => b.role === "leader");
    const seen: RuntimeEvent[] = [];
    b.events.subscribe((e) => seen.push(e));
    await b.store("k").set("c", 3);
    expect(seen.length).toBeGreaterThan(0);
    expect(Math.min(...seen.map((e) => e.seq))).toBeGreaterThan(max);
  });

  it("(d) a cancel from the follower reaches the process on the leader", async () => {
    const cmd = sh`sleep 100`;
    const { a, b, guest } = await pair((g) => g.script(cmd, { hang: true }));
    const p = b.exec(cmd);
    await until(() => a.exec.list().length > 0);
    await until(() => a.exec.list().some((x) => x.inspect().status === "running"));
    p.cancel("test");
    await p.then(
      () => undefined,
      () => undefined,
    );
    await until(() => guest.signals().length > 0);
    expect(guest.signals().map((s) => s.signal)).toContain("TERM");
  });

  it('(e) the default "exclusive" never touches locks or channels', async () => {
    const tabsEnv = fakeTabsEnv();
    const a = await boot({ kernel: { guest: createTestGuest() }, scope: "e", tabsEnv });
    const b = await boot({ kernel: { guest: createTestGuest() }, scope: "e", tabsEnv, tabs: "exclusive" });
    open.push(a, b);
    expect([a.role, b.role]).toEqual(["leader", "leader"]);
    expect(tabsEnv.touched()).toBe(false);
  });

  it("(f) two followers racing for a dead leader's lock: exactly one leads", async () => {
    const tabsEnv = fakeTabsEnv();
    const a = await boot({ kernel: { guest: createTestGuest() }, tabs: "leader", tabsEnv, scope: "r" });
    const b = await boot({ kernel: { guest: createTestGuest() }, tabs: "leader", tabsEnv, scope: "r" });
    const c = await boot({ kernel: { guest: createTestGuest() }, tabs: "leader", tabsEnv, scope: "r" });
    open.push(a, b, c);
    await a.shutdown();
    await until(() => b.role === "leader" || c.role === "leader");
    await tick(100);
    expect([b.role, c.role].filter((r) => r === "leader")).toHaveLength(1);
    await b.store("k").set("x", 1);
    expect(await c.store("k").get("x")).toBe(1);
  });

  it("(g) a shutdown during promotion leaves no second leader", async () => {
    const tabsEnv = fakeTabsEnv();
    const a = await boot({ kernel: { guest: createTestGuest() }, tabs: "leader", tabsEnv, scope: "s" });
    const b = await boot({ kernel: { guest: createTestGuest() }, tabs: "leader", tabsEnv, scope: "s" });
    open.push(a, b);
    await a.shutdown();
    await tick(0);
    await b.shutdown();
    await tick(100);
    expect(tabsEnv.openChannels()).toBe(0);
    const d = await boot({ kernel: { guest: createTestGuest() }, tabs: "leader", tabsEnv, scope: "s" });
    open.push(d);
    expect(d.role).toBe("leader");
  });

  it("(h) shutdown of a follower that never got a welcome resolves promptly", { timeout: 2000 }, async () => {
    const tabsEnv = fakeTabsEnv();
    // A lock holder that serves no channel: the booted tab becomes a follower no leader answers.
    void tabsEnv.locks.request("inbash:h", { mode: "exclusive" }, () => new Promise<void>(() => undefined));
    const b = create({ kernel: { guest: createTestGuest() }, tabs: "leader", tabsEnv, scope: "h" });
    open.push(b);
    const started = b.machine.start().then(() => "started", (e: unknown) => e);
    await tick(30);
    await b.shutdown();
    expect(await started).toBeDefined();
  });
});
