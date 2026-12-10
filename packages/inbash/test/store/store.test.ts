import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeEvent } from "../../src/core/events.ts";
import { envelope, type Json, type OpEnvelope } from "../../src/core/ops.ts";
import { StoreError } from "../../src/runtime/storage.ts";
import type { Entry } from "../../src/runtime/storage.ts";
import { exitCode, guestStoreRequest, parseStoreArgv } from "../../src/runtime/store/index.ts";
import { flush, harness, type Harness } from "./helpers.ts";

let h: Harness;
beforeEach(async () => {
  h = await harness();
});

const results: Json = { fares: [{ carrier: "BA", price: 612.5 }], at: "2026-12-10" };

const storeError = (code: StoreError["code"]): unknown => expect.objectContaining({ name: "StoreError", code });

describe("runtime.store", () => {
  it("round-trips the spec DX", async () => {
    const store = h.runtime.store("flights");
    await store.set("LOS-LHR", results, { ttl: 300 });
    expect(await store.get("LOS-LHR")).toEqual(results);
    expect(await store.entry("LOS-LHR")).toMatchObject({ key: "LOS-LHR", rev: 1, expiresAt: 1_000_000 + 300_000 });
    expect(await store.get("missing")).toBeUndefined();
  });

  it("returns one open handle per namespace, already running", () => {
    const a = h.runtime.store("flights");
    expect(h.runtime.store("flights")).toBe(a);
    expect(h.runtime.store("hotels")).not.toBe(a);
    expect(a.inspect()).toMatchObject({ id: "store:flights", kind: "store", status: "running", label: "flights" });
    expect(a.namespace).toBe("flights");
    expect(h.runtime.store.list().map((s) => s.id)).toEqual(["store:flights", "store:hotels"]);
  });

  it("expires by ttl with an injected clock; sweep emits expire", async () => {
    const store = h.runtime.store("flights");
    await store.set("LOS-LHR", results, { ttl: 300 });
    const seen: (Entry | undefined)[] = [];
    store.watch("LOS-LHR", (e) => seen.push(e));
    expect(store.peek("LOS-LHR")?.value).toEqual(results);
    h.clock.now += 300_000;
    expect(store.peek("LOS-LHR")).toBeUndefined();
    expect(await store.get("LOS-LHR")).toBeUndefined();
    const swept = await h.runtime.sweep();
    expect(swept).toBe(1);
    const expire = h.state.events.tail(10, { types: ["store.written"] }).at(-1);
    expect(expire).toMatchObject({ source: "store:flights", data: { key: "LOS-LHR", op: "expire", rev: 1 } });
    expect(seen).toEqual([undefined]);
    expect(store.inspect().detail).toMatchObject({ keys: 0, bytes: 0 });
  });

  it("freeze rejects writes and allows reads; thaw accepts again", async () => {
    const store = h.runtime.store("flights");
    await store.set("a", 1);
    await store.pause();
    expect(store.inspect().status).toBe("paused");
    await expect(store.set("a", 2)).rejects.toEqual(storeError("frozen"));
    await expect(store.delete("a")).rejects.toEqual(storeError("frozen"));
    await expect(store.clear()).rejects.toEqual(storeError("frozen"));
    expect(await store.get("a")).toBe(1);
    expect(await store.list()).toHaveLength(1);
    await store.resume();
    expect((await store.set("a", 3)).rev).toBe(2);
    expect(await store.get("a")).toBe(3);
  });

  it("close keeps data; reopening gives a new handle with the same data", async () => {
    const first = h.runtime.store("flights");
    await first.set("LOS-LHR", results);
    await first.cancel();
    expect(first.inspect().status).toBe("cancelled");
    await expect(first.get("LOS-LHR")).rejects.toEqual(storeError("closed"));
    await expect(first.set("x", 1)).rejects.toEqual(storeError("closed"));
    const second = h.runtime.store("flights");
    expect(second).not.toBe(first);
    expect(second.inspect().status).toBe("running");
    expect(second.namespace).toBe("flights");
    expect(await second.get("LOS-LHR")).toEqual(results);
  });

  it("ifRev compare-and-set conflicts with StoreError(conflict)", async () => {
    const store = h.runtime.store("flights");
    await expect(store.set("k", "x", { ifRev: 0 })).resolves.toMatchObject({ rev: 1 });
    await expect(store.set("k", "y", { ifRev: 0 })).rejects.toEqual(storeError("conflict"));
    await expect(store.set("k", "y", { ifRev: 1 })).resolves.toMatchObject({ rev: 2 });
    expect(await store.get("k")).toBe("y");
  });

  it("rejects non-JSON with StoreError(not-json) before dispatch", async () => {
    const store = h.runtime.store("flights");
    await flush(); // let store.opened land first
    const before = h.state.events.seq();
    const bad = new Map() as unknown as Json;
    await expect(store.set("k", bad)).rejects.toEqual(storeError("not-json"));
    await expect(store.set("k", Number.NaN)).rejects.toEqual(storeError("not-json"));
    expect(h.state.events.seq()).toBe(before);
  });

  it("watch fires only for its key, and peek stays coherent", async () => {
    const store = h.runtime.store("flights");
    const seen: (Entry | undefined)[] = [];
    const stop = store.watch("a", (e) => seen.push(e));
    await store.set("b", 1);
    await store.set("a", 2);
    expect(store.peek("a")?.value).toBe(2);
    await store.delete("b");
    await store.delete("a");
    expect(store.peek("a")).toBeUndefined();
    stop();
    await store.set("a", 3);
    expect(seen.map((e) => e?.value)).toEqual([2, undefined]);
  });

  it("makes every write an op.dispatched + store.written pair with gap-free seq", async () => {
    const store = h.runtime.store("flights");
    await flush(); // let store.opened land first
    const events: RuntimeEvent[] = [];
    const from = h.state.events.seq();
    h.state.events.subscribe((e) => events.push(e), { since: from });
    await store.set("a", 1);
    await store.set("b", 2, { ttl: 60 });
    await store.delete("a");
    expect(await store.clear()).toBe(1);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => from + 1 + i));
    expect(events.map((e) => [e.type, e.type === "op.dispatched" ? e.data.envelope.op.op : e.type === "store.written" ? e.data.op : null])).toEqual([
      ["op.dispatched", "store.set"],
      ["store.written", "set"],
      ["op.dispatched", "store.set"],
      ["store.written", "set"],
      ["op.dispatched", "store.delete"],
      ["store.written", "delete"],
      ["op.dispatched", "store.clear"],
      ["store.written", "clear"],
    ]);
    const dispatched = events[2];
    expect(dispatched?.type === "op.dispatched" && dispatched.data.envelope).toMatchObject({
      origin: "local",
      op: { op: "store.set", ns: "flights", key: "b", value: 2, ttl: 60 },
    });
    expect(store.inspect().detail).toMatchObject({ namespace: "flights", keys: 0, bytes: 0, lastWriteAt: 1_000_000 });
  });

  it("keeps StoreDetail current", async () => {
    const store = h.runtime.store("flights");
    await store.set("ab", { x: 1 });
    expect(store.inspect().detail).toEqual({ namespace: "flights", keys: 1, bytes: 2 + 7, lastWriteAt: 1_000_000 });
    h.clock.now += 5;
    await store.set("ab", "hey");
    await store.set("c", null);
    expect(store.inspect().detail).toEqual({ namespace: "flights", keys: 2, bytes: 2 + 5 + 1 + 4, lastWriteAt: 1_000_005 });
  });

  it("lists by prefix and estimates storage in Node", async () => {
    const store = h.runtime.store("flights");
    await store.set("LOS-LHR", 1);
    await store.set("LOS-JFK", 2);
    await store.set("ABV-LHR", 3);
    expect((await store.list({ prefix: "LOS-" })).map((e) => e.key).sort()).toEqual(["LOS-JFK", "LOS-LHR"]);
    const estimate = await h.runtime.store.estimate();
    expect(estimate.persisted).toBe(false);
    expect(estimate.usage).toBeGreaterThan(0);
    expect(estimate.quota).toBeGreaterThan(estimate.usage);
  });
});

describe("store fixes (S-fix)", () => {
  const clone = (env: OpEnvelope): OpEnvelope => JSON.parse(JSON.stringify(env)) as OpEnvelope;

  it("R1 carries ifRev on the Op: a JSON-cloned envelope still conflicts", async () => {
    await h.dispatch(clone(envelope({ op: "store.set", ns: "flights", key: "k", value: 1, ifRev: 0 }, "tab:b", 1)));
    await expect(h.dispatch(clone(envelope({ op: "store.set", ns: "flights", key: "k", value: 2, ifRev: 0 }, "tab:b", 2)))).rejects.toEqual(
      storeError("conflict"),
    );
    expect(await h.runtime.store("flights").get("k")).toBe(1);
    const sent = h.state.events.tail(10, { types: ["op.dispatched"] }).at(-1);
    expect(sent?.type === "op.dispatched" && sent.data.envelope.op).toMatchObject({ op: "store.set", ifRev: 0 });
  });

  it("R2 delete event carries the db rev and ns", async () => {
    const store = h.runtime.store("flights");
    await store.set("a", 1);
    await store.set("a", 2);
    expect(await store.delete("a")).toBe(true);
    expect(h.state.events.tail(10, { types: ["store.written"] }).at(-1)).toMatchObject({ data: { ns: "flights", key: "a", op: "delete", rev: 2 } });
  });

  it("R2 sweeps an unopened namespace without opening a handle", async () => {
    await h.db.kvSet("hotels", "k", 1, { ttl: 1 });
    h.clock.now += 1_000;
    expect(await h.runtime.sweep()).toBe(1);
    expect(h.runtime.store.list()).toEqual([]);
    expect(h.state.get("store:hotels")).toBeUndefined();
    expect(h.state.events.tail(10, { types: ["store.written"] }).at(-1)).toMatchObject({ data: { ns: "hotels", key: "k", op: "expire", rev: 1 } });
  });

  it("R2 sweeps a closed namespace without reopening it", async () => {
    const store = h.runtime.store("flights");
    await store.set("k", 1, { ttl: 1 });
    await store.cancel();
    h.clock.now += 1_000;
    expect(await h.runtime.sweep()).toBe(1);
    expect(h.runtime.store.list()).toEqual([]);
    expect(store.inspect().status).toBe("cancelled");
    expect(h.state.events.tail(10, { types: ["store.written"] }).at(-1)).toMatchObject({ data: { key: "k", op: "expire", rev: 1 } });
  });

  it("R3 close clears watchers and cache; peek throws closed; no leaked listeners", async () => {
    const first = h.runtime.store("flights");
    await first.set("a", 1);
    const seen: unknown[] = [];
    first.watch("a", (e) => seen.push(e));
    await first.cancel();
    expect(() => first.peek("a")).toThrow(expect.objectContaining({ name: "StoreError", code: "closed" }));
    const second = h.runtime.store("flights");
    await second.set("a", 2);
    const kvGet = vi.spyOn(h.db, "kvGet");
    await h.db.kvSet("flights", "a", 3);
    h.state.commit("store:flights", {}, [{ type: "store.written", data: { ns: "flights", key: "a", op: "set", rev: 3 } }]);
    await flush();
    expect(seen).toEqual([]);
    expect(kvGet).toHaveBeenCalledTimes(1); // the open handle only, not the closed one
  });

  it("R4 peek is unchanged after a CAS conflict and empty after clear", async () => {
    const store = h.runtime.store("flights");
    await store.set("a", 1);
    await expect(store.set("a", 2, { ifRev: 0 })).rejects.toEqual(storeError("conflict"));
    expect(store.peek("a")).toMatchObject({ value: 1, rev: 1 });
    await store.clear();
    expect(store.peek("a")).toBeUndefined();
  });

  it("R4 peek reflects a write from a second handle (another tab, mirrored event)", async () => {
    const store = h.runtime.store("flights");
    await store.set("a", 1);
    const seen: unknown[] = [];
    store.watch("a", (e) => seen.push(e?.value));
    await h.db.kvSet("flights", "a", 9);
    h.state.commit("store:flights", {}, [{ type: "store.written", data: { ns: "flights", key: "a", op: "set", rev: 2 } }]);
    expect(store.peek("a")).toBeUndefined(); // invalidated at once
    await flush();
    expect(store.peek("a")).toMatchObject({ value: 9, rev: 2 });
    expect(seen).toEqual([9]);
    await h.db.kvDelete("flights", "a");
    h.state.commit("store:flights", {}, [{ type: "store.written", data: { ns: "flights", key: "a", op: "delete", rev: 2 } }]);
    await flush();
    expect(store.peek("a")).toBeUndefined();
    expect(seen).toEqual([9, undefined]);
  });

  it("reopens with the same id and real counts from store.opened", async () => {
    const first = h.runtime.store("flights");
    await first.set("ab", { x: 1 });
    await first.set("c", null);
    await first.cancel();
    const second = h.runtime.store("flights");
    expect(second.inspect().id).toBe("store:flights");
    await flush();
    expect(second.inspect().detail).toMatchObject({ keys: 2, bytes: 2 + 7 + 1 + 4 });
    expect(h.state.events.tail(10, { types: ["store.opened"] }).at(-1)).toMatchObject({
      source: "store:flights",
      data: { ns: "flights", keys: 2, bytes: 2 + 7 + 1 + 4 },
    });
  });

  it("R5 delete reports the real rev even with a cold cache", async () => {
    const first = h.runtime.store("flights");
    await first.set("a", 1);
    await first.set("a", 2);
    await first.cancel();
    expect(await h.runtime.store("flights").delete("a")).toBe(true);
    expect(h.state.events.tail(10, { types: ["store.written"] }).at(-1)).toMatchObject({ data: { key: "a", op: "delete", rev: 2 } });
  });
});

describe("guest store RPC", () => {
  it("parses the CLI argv into RPCs", () => {
    expect(parseStoreArgv(["store", "get", "flights", "LOS-LHR"])).toEqual({ call: "store.get", ns: "flights", key: "LOS-LHR" });
    expect(parseStoreArgv(["store", "set", "flights", "LOS-LHR", "--ttl", "300"], '{"a":1}')).toEqual({
      call: "store.set",
      ns: "flights",
      key: "LOS-LHR",
      value: { a: 1 },
      ttl: 300,
    });
    expect(parseStoreArgv(["store", "list", "flights", "LOS-"])).toEqual({ call: "store.list", ns: "flights", prefix: "LOS-" });
    expect(() => parseStoreArgv(["store", "get", "flights"])).toThrow(/usage/);
    expect(() => parseStoreArgv(["store", "set", "flights", "k"], "{nope")).toThrow(StoreError);
  });

  it("maps writes to Ops with origin guest:<processId> and reads to reads", () => {
    const write = guestStoreRequest({ n: 1, from: "p7", rpc: { call: "store.set", ns: "flights", key: "k", value: 1, ttl: 30 } }, 5);
    expect(write).toMatchObject({ kind: "op", envelope: { v: 1, at: 5, origin: "guest:p7", op: { op: "store.set", ns: "flights", key: "k", value: 1, ttl: 30 } } });
    expect(guestStoreRequest({ n: 2, from: null, rpc: { call: "store.delete", ns: "f", key: "k" } }, 5)).toMatchObject({
      kind: "op",
      envelope: { origin: "guest:unknown", op: { op: "store.delete", ns: "f", key: "k" } },
    });
    expect(guestStoreRequest({ n: 3, from: "p7", rpc: { call: "store.get", ns: "flights", key: "LOS-LHR" } }, 5)).toEqual({
      kind: "get",
      ns: "flights",
      key: "LOS-LHR",
    });
  });

  it("serves `store get flights LOS-LHR` with exit 0 when present and 1 when missing", async () => {
    const rpc = parseStoreArgv(["store", "get", "flights", "LOS-LHR"]);
    const missing = await h.runtime.guestRpc({ n: 1, from: "p7", rpc });
    expect(missing).toMatchObject({ ok: false, code: "not-found" });
    expect(exitCode(missing)).toBe(1);

    const set = await h.runtime.guestRpc({ n: 2, from: "p7", rpc: parseStoreArgv(["store", "set", "flights", "LOS-LHR"], JSON.stringify(results)) });
    expect(set).toMatchObject({ ok: true, value: { key: "LOS-LHR", rev: 1 } });
    expect(exitCode(set)).toBe(0);
    const op = h.state.events.tail(10, { types: ["op.dispatched"] }).at(-1);
    expect(op?.type === "op.dispatched" && op.data.envelope.origin).toBe("guest:p7");

    const found = await h.runtime.guestRpc({ n: 3, from: "p7", rpc });
    expect(found).toEqual({ ok: true, value: results });
    expect(exitCode(found)).toBe(0);
    expect(await h.runtime.store("flights").get("LOS-LHR")).toEqual(results);
  });

  it("reports frozen guest writes as errors (exit 2)", async () => {
    await h.runtime.store("flights").pause();
    const result = await h.runtime.guestRpc({ n: 1, from: "p7", rpc: { call: "store.set", ns: "flights", key: "k", value: 1 } });
    expect(result).toMatchObject({ ok: false, code: "frozen" });
    expect(exitCode(result)).toBe(2);
  });
});
