/**
 * The follower against a hand-driven channel: relay timeout, re-send after a handover,
 * stale replies, seq reset on a new leader, and a failed post.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createFollower, type Follower } from "../../src/runtime/tabs/follower.ts";
import type { ChannelApi } from "../../src/runtime/tabs/env.ts";
import type { Message } from "../../src/runtime/tabs/protocol.ts";
import { sh } from "../../src/core/command.ts";

const TAB = "me";
const tick = (ms = 10): Promise<void> => new Promise((r) => setTimeout(r, ms));

function harness(options: { relayTimeoutMs?: number; helloMs?: number; failPost?: boolean } = {}) {
  const posted: Message[] = [];
  let fail = options.failPost === true;
  const channel: ChannelApi = {
    postMessage: (m) => {
      if (fail && (m as Message).t === "call") throw new DOMException("cannot clone", "DataCloneError");
      posted.push(structuredClone(m) as Message);
    },
    onmessage: null,
    close: () => undefined,
  };
  const follower = createFollower({ tabId: TAB, channel, onError: () => undefined, helloMs: options.helloMs ?? 5, ...(options.relayTimeoutMs === undefined ? {} : { relayTimeoutMs: options.relayTimeoutMs }) });
  const send = (m: Message): void => channel.onmessage?.({ data: m });
  const welcome = (leader: string, seq = 0): void => send({ t: "welcome", to: TAB, leader, seq, controllers: [], policy: { allow: [] } });
  const calls = (): Extract<Message, { t: "call" }>[] => posted.filter((m): m is Extract<Message, { t: "call" }> => m.t === "call");
  return { follower, send, welcome, calls, posted, setFail: (v: boolean) => (fail = v) };
}

const open: Follower[] = [];
afterEach(() => {
  for (const f of open.splice(0)) f.close();
});
async function connected(options?: Parameters<typeof harness>[0]) {
  const h = harness(options);
  open.push(h.follower);
  const c = h.follower.connect();
  h.welcome("L1");
  await c;
  return h;
}
const ok = (cid: string, value: unknown = null): Message => ({ t: "reply", to: TAB, cid, ok: true, value, entries: [] });

describe("follower relay", () => {
  it("re-sends an in-flight dispatch to a new leader with the same envelope and resolves", async () => {
    const h = await connected();
    const p = h.follower.runtime.dispatch({ op: "store.set", ns: "k", key: "a", value: 1 });
    await tick();
    expect(h.calls()).toHaveLength(1);
    const first = h.calls()[0]!;
    h.send({ t: "bye", leader: "L1" });
    h.welcome("L2");
    await tick();
    const calls = h.calls();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.cid).toBe(first.cid);
    expect(calls[1]!.call).toEqual(first.call);
    h.send(ok(first.cid, null));
    await expect(p).resolves.toBeDefined();
  });

  it("rejects with leader-lost after relayTimeoutMs and clears the timer on settle", async () => {
    const h = await connected({ relayTimeoutMs: 40 });
    const slow = h.follower.runtime.dispatch({ op: "store.set", ns: "k", key: "a", value: 1 });
    const slowErr = slow.then(() => null, (e: unknown) => e);
    const fast = h.follower.runtime.dispatch({ op: "store.set", ns: "k", key: "b", value: 1 });
    await tick();
    h.send(ok(h.calls()[1]!.cid));
    await fast;
    expect(await slowErr).toMatchObject({ code: "leader-lost" });
    // The settled call's timer is gone: a new leader finds nothing to re-send for it.
    h.welcome("L2");
    await tick();
    expect(h.calls()).toHaveLength(2);
  });

  it("ignores a stale or foreign reply", async () => {
    const h = await connected();
    const p = h.follower.runtime.dispatch({ op: "store.set", ns: "k", key: "a", value: 1 });
    await tick();
    const { cid } = h.calls()[0]!;
    h.send({ t: "reply", to: "someone-else", cid, ok: true, value: null, entries: [] });
    h.send(ok("unknown-cid"));
    let done = false;
    void p.then(() => (done = true), () => (done = true));
    await tick();
    expect(done).toBe(false);
    h.send(ok(cid));
    await p;
    h.send({ t: "reply", to: TAB, cid, ok: false, error: { name: "Error", code: "x", message: "late" } });
    await tick();
  });

  it("resets seq to a new leader's lower seq", async () => {
    const h = await connected();
    h.send({ t: "events", leader: "L1", batch: [{ event: { seq: 10, type: "store.written", source: "store:k", data: { ns: "k", key: "a" } } as never }] });
    expect(h.follower.seq()).toBe(10);
    h.send({ t: "bye", leader: "L1" });
    h.welcome("L2", 5);
    expect(h.follower.seq()).toBe(5);
    h.send({ t: "events", leader: "L2", batch: [{ event: { seq: 6, type: "store.written", source: "store:k", data: { ns: "k", key: "b" } } as never }] });
    expect(h.follower.seq()).toBe(6);
  });

  it("does not leak a waiter when the post throws", async () => {
    const h = await connected();
    h.setFail(true);
    await expect(h.follower.runtime.dispatch({ op: "store.set", ns: "k", key: "a", value: 1 })).rejects.toBeDefined();
    h.setFail(false);
    h.welcome("L2");
    await tick();
    expect(h.calls()).toHaveLength(0);
  });

  it("restarts the hello interval after bye", async () => {
    const h = await connected({ helloMs: 5 });
    h.send({ t: "bye", leader: "L1" });
    const before = h.posted.filter((m) => m.t === "hello").length;
    await tick(60);
    expect(h.posted.filter((m) => m.t === "hello").length).toBeGreaterThan(before + 2);
  });

  it("relays an agent-trust exec as agent", async () => {
    const h = await connected();
    void h.follower.runtime.exec(sh`echo hi`).then(() => undefined, () => undefined);
    await tick();
    const call = h.calls()[0]!.call;
    expect(call.k).toBe("dispatch");
    if (call.k === "dispatch") expect((call.envelope as { trust?: string }).trust).toBe("agent");
  });

  it("stops notifying an unsubscribed observer", async () => {
    const h = await connected();
    h.send({ t: "events", leader: "L1", batch: [] });
    const seen: number[] = [];
    const off = h.follower.runtime.state.subscribe(() => seen.push(1));
    off();
    h.welcome("L1", 1);
    expect(seen).toHaveLength(0);
  });

  it("lets the machine be observed before the first welcome", async () => {
    const h = harness();
    open.push(h.follower);
    const seen: string[] = [];
    const off = h.follower.runtime.machine.observe((snap) => seen.push(snap.status));
    const c = h.follower.connect();
    h.send({ t: "welcome", to: TAB, leader: "L1", seq: 0, policy: { allow: [] }, controllers: [{ snapshot: { id: "machine:main", kind: "machine", status: "running", rev: 1 } as never, caps: {} }] });
    await c;
    await tick();
    expect(h.follower.runtime.machine.inspect().status).toBe("running");
    off();
  });

  it("a call issued while no leader exists rejects with leader-lost when the follower closes", { timeout: 2000 }, async () => {
    const h = harness();
    open.push(h.follower);
    void h.follower.connect();
    const p = h.follower.runtime.dispatch({ op: "store.set", ns: "k", key: "a", value: 1 });
    const settled = p.then(() => "resolved", (e: unknown) => e);
    await tick();
    h.follower.close();
    const result = await settled;
    expect(result).toBeInstanceOf(Error);
  });
});
