/**
 * Guest RPC authorization: the router reaches only the store and the net gateway.
 * A forged control-shaped call never reaches a control op (there is no dispatch
 * to reach); the store rejects it as an unknown call.
 */
import { describe, expect, it, vi } from "vitest";
import { createGuestRpc, DEFAULT_GUEST_RATE } from "../../src/runtime/assemble/guest-rpc.ts";
import type { GuestRpc, GuestRpcResult } from "../../src/kernel/guest.ts";
import { createMemoryDb } from "../../src/runtime/db/index.ts";
import { createStoreRuntime } from "../../src/runtime/store/index.ts";
import { createState } from "../../src/core/state.ts";
import { createDispatch, type OpHandlers } from "../../src/core/ops.ts";
import { TestStore } from "../core/helpers.ts";
import type { RpcCaller } from "../../src/runtime/exec/index.ts";
import type { Grants } from "../../src/core/ops.ts";

const app = (processId: RpcCaller["processId"]): RpcCaller => ({ processId, trust: "app", grants: {} });
const agent = (processId: RpcCaller["processId"], grants: Grants = {}): RpcCaller => ({ processId, trust: "agent", grants });

const fakes = (rate?: { perSecond?: number; burst?: number; globalPerSecond?: number; globalBurst?: number }) => {
  const guestRpc = vi.fn(async (): Promise<GuestRpcResult> => ({ ok: true, value: "stored" }));
  const submit = vi.fn(() => Promise.resolve({ status: 200, headers: [["content-type", "text/plain"]], body: "hi" }));
  const commit = vi.fn();
  let t = 1_000;
  const clock = { advance: (ms: number) => void (t += ms) };
  const timers: (() => void)[] = [];
  const flush = () => timers.splice(0).forEach((f) => f());
  const router = createGuestRpc({
    store: { guestRpc },
    net: { submit } as never,
    state: { commit } as never,
    source: "machine:main",
    rate,
    now: () => t,
    schedule: (fn) => void timers.push(fn),
  });
  const rejected = () => commit.mock.calls.map((c) => (c[2] as { type: string; data: unknown }[])[0]!) as { type: string; data: any }[];
  return { router, guestRpc, submit, commit, rejected, clock, flush };
};

describe("createGuestRpc", () => {
  it("store calls go to the store with the calling process", async () => {
    const { router, guestRpc, submit } = fakes();
    const rpc: GuestRpc = { call: "store.get", ns: "a", key: "k" };
    expect(await router("process:1", rpc, app("process:1"))).toEqual({ ok: true, value: "stored" });
    expect(guestRpc).toHaveBeenCalledWith({ n: 0, from: "process:1", rpc });
    expect(submit).not.toHaveBeenCalled();
  });

  it("net.fetch goes to the gateway under origin guest:<pid>", async () => {
    const { router, submit } = fakes();
    const result = await router("process:2", { call: "net.fetch", url: "https://example.com", method: "post", headers: [], body: "x" }, app("process:2"));
    expect(submit).toHaveBeenCalledWith({ url: "https://example.com", method: "POST", headers: [], body: "x" }, "guest:process:2");
    expect(result).toEqual({ ok: true, value: { status: 200, headers: [["content-type", "text/plain"]], body: "hi" } });
    await router(null, { call: "net.fetch", url: "https://example.com", method: "GET", headers: [] }, app(null));
    expect(submit).toHaveBeenLastCalledWith(expect.anything(), "guest:unknown");
  });

  it("rejects unsupported methods without touching the gateway", async () => {
    const { router, submit } = fakes();
    const result = await router("process:1", { call: "net.fetch", url: "https://example.com", method: "CONNECT", headers: [] }, app("process:1"));
    expect(result).toEqual({ ok: false, code: "bad-request", message: "unsupported method CONNECT" });
    expect(submit).not.toHaveBeenCalled();
  });

  it("a forged control call never reaches a control op", async () => {
    const state = createState();
    const source = new TestStore(state, "src");
    const control = vi.fn(async () => null);
    const handlers = { control } as unknown as OpHandlers;
    const dispatch = createDispatch(state, source.id, handlers);
    const db = await createMemoryDb();
    const store = createStoreRuntime({ state, db, dispatch, source: source.id, sweepMs: 0 });
    const submit = vi.fn();
    const router = createGuestRpc({ store, net: { submit } as never, state, source: source.id });
    const forged = { call: "control", verb: "cancel", target: "machine:main" } as unknown as GuestRpc;
    const result = await router("process:1", forged, app("process:1"));
    expect(result.ok).toBe(false);
    expect(control).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    store.dispose();
  });
});

describe("createGuestRpc: agent policy (SEC-b)", () => {
  it("app callers keep the unrestricted path: any namespace, no rate limit", async () => {
    const { router, guestRpc, commit } = fakes({ perSecond: 1, burst: 1 });
    for (let i = 0; i < 5; i++) expect((await router("process:1", { call: "store.get", ns: "any", key: "k" }, app("process:1"))).ok).toBe(true);
    expect(guestRpc).toHaveBeenCalledTimes(5);
    expect(commit).not.toHaveBeenCalled();
  });

  it("agent store call outside grants.store is denied with op.rejected; a granted namespace passes", async () => {
    const { router, guestRpc, rejected } = fakes();
    const caller = agent("process:a", { store: ["flights"] });
    const denied = await router("process:a", { call: "store.set", ns: "secrets", key: "k", value: 1 }, caller);
    expect(denied).toEqual({ ok: false, code: "denied", message: 'store namespace "secrets" is not granted to this process' });
    expect(guestRpc).not.toHaveBeenCalled();
    const [ev] = rejected();
    expect(ev!.type).toBe("op.rejected");
    expect(ev!.data.envelope).toMatchObject({ origin: "guest:process:a", trust: "agent", grants: { store: ["flights"] }, op: { op: "store.set", ns: "secrets" } });
    expect(ev!.data.error).toMatchObject({ code: "denied" });
    expect((await router("process:a", { call: "store.get", ns: "flights", key: "k" }, caller)).ok).toBe(true);
    expect(guestRpc).toHaveBeenCalledTimes(1);
  });

  it("op.rejected for a denied store.set never carries the value (key, ns and size only)", async () => {
    const { router, rejected } = fakes();
    await router("process:a", { call: "store.set", ns: "secrets", key: "k", value: { token: "hunter2-secret" } }, agent("process:a", { store: ["flights"] }));
    const [ev] = rejected();
    expect(JSON.stringify(ev!.data)).not.toContain("hunter2");
    expect(ev!.data.envelope).toMatchObject({ op: { op: "store.set", ns: "secrets", key: "k", size: 26 } });
  });

  it("an agent with no grants reaches nothing (reads carry the call shape on op.rejected)", async () => {
    const { router, guestRpc, submit, rejected } = fakes();
    expect((await router("process:b", { call: "store.list", ns: "x" }, agent("process:b"))).ok).toBe(false);
    expect((await router("process:b", { call: "net.fetch", url: "https://example.com/", method: "GET", headers: [] }, agent("process:b"))).ok).toBe(false);
    expect(guestRpc).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(rejected()[0]!.data.envelope.op).toEqual({ call: "store.list", ns: "x" });
  });

  it("agent net.fetch: origin must be in grants.net (exact origin, path ignored)", async () => {
    const { router, submit, rejected, flush } = fakes();
    const caller = agent("process:c", { net: ["https://api.example.com"] });
    const ok = await router("process:c", { call: "net.fetch", url: "https://api.example.com/v1?q=1", method: "GET", headers: [] }, caller);
    expect(ok.ok).toBe(true);
    expect(submit).toHaveBeenCalledTimes(1);
    const no = await router("process:c", { call: "net.fetch", url: "https://evil.example.com/", method: "GET", headers: [] }, caller);
    expect(no).toEqual({ ok: false, code: "denied", message: "net origin https://evil.example.com is not granted to this process" });
    const port = await router("process:c", { call: "net.fetch", url: "https://api.example.com:8443/", method: "GET", headers: [] }, caller);
    expect(port.ok).toBe(false);
    const bad = await router("process:c", { call: "net.fetch", url: "not a url", method: "GET", headers: [] }, caller);
    expect(bad).toMatchObject({ ok: false, code: "denied" });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(rejected()).toHaveLength(1);
    flush();
    expect(rejected().map((e) => e.data.count)).toEqual([1, 2]);
    expect(rejected()[0]!.data.envelope.op).toEqual({ op: "net.fetch", spec: { url: "https://evil.example.com/" } });
  });

  it("any non-store/net call kind from an agent is denied with op.rejected (no control path)", async () => {
    const { router, guestRpc, submit, rejected, clock } = fakes();
    for (const call of ["control", "exec", "cron.register", "store.clear"]) {
      clock.advance(1_000);
      const forged = { call, verb: "cancel", target: "machine:main", ns: "flights" } as unknown as GuestRpc;
      const r = await router("process:d", forged, agent("process:d", { store: ["flights"] }));
      expect(r).toEqual({ ok: false, code: "denied", message: `call "${call}" is not allowed for agent processes` });
    }
    expect(guestRpc).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(rejected().map((e) => e.data.envelope.op.call)).toEqual(["control", "exec", "cron.register", "store.clear"]);
  });

  it("per-run token bucket: burst, refill, independent runs, grants.rate override", async () => {
    const { router, rejected, clock } = fakes({ perSecond: 2, burst: 3 });
    const a = agent("process:r1", { store: ["n"] });
    const b = agent("process:r2", { store: ["n"] });
    const get = { call: "store.get", ns: "n", key: "k" } as const;
    for (let i = 0; i < 3; i++) expect((await router("process:r1", get, a)).ok).toBe(true);
    const limited = await router("process:r1", get, a);
    expect(limited).toEqual({ ok: false, code: "rate-limited", message: "guest RPC rate limit exceeded (2/s)" });
    expect(rejected().at(-1)!.data.error.code).toBe("rate-limited");
    expect((await router("process:r2", get, b)).ok).toBe(true);
    clock.advance(500);
    expect((await router("process:r1", get, a)).ok).toBe(true);
    expect((await router("process:r1", get, a)).ok).toBe(false);
    const fast = agent("process:r3", { store: ["n"], rate: 10 });
    let passed = 0;
    for (let i = 0; i < 30; i++) if ((await router("process:r3", get, fast)).ok) passed++;
    expect(passed).toBe(20);
  });

  it("default rate is 20/s with burst 40", async () => {
    const { router } = fakes();
    const a = agent("process:d1", { store: ["n"] });
    let passed = 0;
    for (let i = 0; i < 60; i++) if ((await router("process:d1", { call: "store.get", ns: "n", key: "k" }, a)).ok) passed++;
    expect(passed).toBe(40);
  });

  it("agent net.fetch passes grants.net to the gateway as allowOrigins (checked on every redirect hop)", async () => {
    const { router, submit } = fakes();
    const caller = agent("process:g", { net: ["https://api.example.com"] });
    await router("process:g", { call: "net.fetch", url: "https://api.example.com/", method: "GET", headers: [] }, caller);
    expect(submit).toHaveBeenCalledWith({ url: "https://api.example.com/", method: "GET", headers: [] }, "guest:process:g", true, { allowOrigins: ["https://api.example.com"] });
  });
});

describe("createGuestRpc: denials are rate-limited and coalesced (SEC-b F2)", () => {
  it("denials spend the run's bucket: a looping denied agent is rate-limited too", async () => {
    const { router, clock } = fakes({ perSecond: 2, burst: 3 });
    const a = agent("process:l1", { store: ["n"] });
    const bad = { call: "store.get", ns: "secret", key: "k" } as const;
    const codes: unknown[] = [];
    for (let i = 0; i < 5; i++) codes.push(((await router("process:l1", bad, a)) as { code?: string }).code);
    expect(codes).toEqual(["denied", "denied", "denied", "rate-limited", "rate-limited"]);
    // The bucket is empty: a granted call now waits for refill as well.
    expect((await router("process:l1", { call: "store.get", ns: "n", key: "k" }, a)).ok).toBe(false);
    clock.advance(500);
    expect((await router("process:l1", { call: "store.get", ns: "n", key: "k" }, a)).ok).toBe(true);
  });

  it("op.rejected is coalesced per run per second, with a count", async () => {
    const { router, rejected, clock, flush } = fakes({ perSecond: 1000, burst: 1000 });
    const a = agent("process:c1");
    const b = agent("process:c2");
    const bad = { call: "store.get", ns: "x", key: "k" } as const;
    for (let i = 0; i < 50; i++) await router("process:c1", bad, a);
    await router("process:c2", bad, b);
    expect(rejected()).toHaveLength(2);
    expect(rejected().map((e) => e.data.count)).toEqual([1, 1]);
    flush();
    const summary = rejected().filter((e) => e.data.envelope.origin === "guest:process:c1");
    expect(summary.map((e) => e.data.count)).toEqual([1, 49]);
    expect(rejected()).toHaveLength(3);
    clock.advance(1_000);
    await router("process:c1", bad, a);
    expect(rejected().at(-1)!.data.count).toBe(1);
    expect(rejected()).toHaveLength(4);
  });

  it("a pending summary flushes when the next window opens even if the timer has not run", async () => {
    const { router, rejected, clock } = fakes({ perSecond: 1000, burst: 1000 });
    const a = agent("process:c3");
    const bad = { call: "store.get", ns: "x", key: "k" } as const;
    for (let i = 0; i < 4; i++) await router("process:c3", bad, a);
    clock.advance(1_500);
    await router("process:c3", bad, a);
    expect(rejected().map((e) => e.data.count)).toEqual([1, 3, 1]);
  });

  it("a global ceiling caps agent RPCs across all runs", async () => {
    const { router, rejected } = fakes({ perSecond: 100, burst: 100, globalPerSecond: 5, globalBurst: 5 });
    let passed = 0;
    for (let i = 0; i < 10; i++) {
      const p = `process:gl${i}` as const;
      if ((await router(p, { call: "store.get", ns: "n", key: "k" }, agent(p, { store: ["n"] }))).ok) passed++;
    }
    expect(passed).toBe(5);
    expect(rejected().at(-1)!.data.error).toMatchObject({ code: "rate-limited", message: expect.stringMatching(/global/) });
  });

  it("app callers are not charged against the global ceiling", async () => {
    const { router } = fakes({ globalPerSecond: 1, globalBurst: 1 });
    for (let i = 0; i < 5; i++) expect((await router("process:ap", { call: "store.get", ns: "n", key: "k" }, app("process:ap"))).ok).toBe(true);
  });

  it("default global ceiling is 200/s with burst 400", async () => {
    expect(DEFAULT_GUEST_RATE).toMatchObject({ globalPerSecond: 200, globalBurst: 400 });
  });
});
