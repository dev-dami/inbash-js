import { describe, expect, it } from "vitest";
import type { RuntimeEvent } from "../../src/core/events.ts";
import { createState } from "../../src/core/state.ts";
import { TestStore, tick } from "./helpers.ts";

describe("RuntimeState", () => {
  it("seq is gap-free across 10k commits from interleaved controllers", async () => {
    const state = createState({ retain: 20_000 });
    const seen: number[] = [];
    state.events.subscribe((e) => seen.push(e.seq), { since: 0 });
    const stores = Array.from({ length: 10 }, (_, i) => new TestStore(state, `s${i}`));
    await Promise.all(
      stores.map(async (s, i) => {
        for (let n = 0; n < 1000; n++) {
          s.write(`k${n}`);
          if ((n + i) % 7 === 0) await tick();
        }
      }),
    );
    expect(seen.length).toBe(10 + 10_000);
    seen.forEach((seq, i) => expect(seq).toBe(i + 1));
    expect(state.events.seq()).toBe(10_010);
    expect(state.getSnapshot().seq).toBe(10_010);
    for (const s of stores) expect(s.inspect().detail.keys).toBe(1000);
  });

  it("re-registering a terminal id starts a new lifetime with no children", async () => {
    const state = createState();
    const parent = new TestStore(state, "p");
    const child = new TestStore(state, "c", { parent: "store:p" });
    await parent.start();
    await child.start();
    expect(state.children("store:p").map((c) => c.id)).toEqual(["store:c"]);
    parent.succeed();
    const again = new TestStore(state, "p");
    expect(state.children("store:p")).toEqual([]);
    await again.start();
    await again.cancel("stop");
    expect(child.inspect().status).toBe("running");
  });

  it("snapshot identity is stable until rev changes", () => {
    const state = createState();
    const s = new TestStore(state, "a");
    const before = s.inspect();
    const rt = state.getSnapshot();
    expect(s.inspect()).toBe(before);
    expect(state.getSnapshot()).toBe(rt);
    expect(rt.controllers.get("store:a")).toBe(before);

    s.note("x"); // event only: seq moves, controller snapshot does not
    expect(s.inspect()).toBe(before);
    expect(state.getSnapshot()).not.toBe(rt);
    expect(state.getSnapshot().controllers.get("store:a")).toBe(before);

    s.write("y");
    const after = s.inspect();
    expect(after).not.toBe(before);
    expect(after.rev).toBe(before.rev + 1);
    expect(after.seq).toBe(state.events.seq());
    expect(s.inspect()).toBe(after);
  });

  it("state listeners run before event listeners, and see the committed snapshot", () => {
    const state = createState();
    const s = new TestStore(state, "a");
    const order: string[] = [];
    state.subscribe((snap) => order.push(`state:${snap.seq}`));
    state.events.subscribe((e) => {
      order.push(`event:${e.seq}`);
      expect(state.getSnapshot().seq).toBeGreaterThanOrEqual(e.seq);
    });
    s.write("k");
    expect(order).toEqual(["state:2", "event:2"]);
  });

  it("subscribe({since}) while commits race yields each event exactly once, in order", async () => {
    const state = createState({ retain: 50_000 });
    const stores = Array.from({ length: 4 }, (_, i) => new TestStore(state, `r${i}`));
    const subs: { since: number; got: number[] }[] = [];
    const join = (since: number): void => {
      const sub = { since, got: [] as number[] };
      subs.push(sub);
      state.events.subscribe((e) => sub.got.push(e.seq), { since });
    };
    // Some subscribers join from inside a listener, mid-delivery, while commits nest.
    state.events.subscribe((e: RuntimeEvent) => {
      if (e.seq % 97 === 0) join(Math.max(0, e.seq - 50));
      if (e.seq % 101 === 0) stores[0]!.note("nested");
    });
    await Promise.all(
      stores.map(async (s, i) => {
        for (let n = 0; n < 500; n++) {
          s.write(`k${n}`);
          if (n % (3 + i) === 0) {
            join(Math.floor(state.events.seq() * ((n * 7919) % 100) / 100));
            await tick();
          }
        }
      }),
    );
    const last = state.events.seq();
    expect(subs.length).toBeGreaterThan(50);
    for (const { since, got } of subs) {
      expect(got).toEqual(Array.from({ length: last - since }, (_, i) => since + i + 1));
    }
  });

  it("tail and filters read the ring", () => {
    const state = createState({ retain: 3 });
    const a = new TestStore(state, "a");
    new TestStore(state, "b");
    a.write("1");
    a.write("2");
    expect(state.events.tail(10).map((e) => e.seq)).toEqual([2, 3, 4]);
    expect(state.events.tail(1, { types: ["store.written"], source: "store:a" }).map((e) => e.seq)).toEqual([4]);
    expect(state.events.tail(10, { types: ["controller.registered"] }).map((e) => e.source)).toEqual(["store:b"]);
  });

  it("registry: get, list, children, evict", async () => {
    const now = { t: 1000 };
    const state = createState({ now: () => now.t });
    const p = new TestStore(state, "p");
    const c = new TestStore(state, "c", { parent: "store:p" });
    expect(state.get("store:p")).toBe(p);
    expect(state.list("store")).toEqual([p, c]);
    expect(state.list("job")).toEqual([]);
    expect(state.children("store:p")).toEqual([c]);
    expect(() => new TestStore(state, "p")).toThrow();
    await c.cancel();
    now.t = 5000;
    expect(state.evict(1000)).toBe(1);
    expect(state.get("store:c")).toBeUndefined();
    expect(state.children("store:p")).toEqual([]);
  });

  it("subscribe({since}) older than the ring delivers stream.gap first, then replays", () => {
    const state = createState({ retain: 3 });
    const a = new TestStore(state, "a"); // seq 1
    for (let i = 0; i < 5; i++) a.write(`k${i}`); // seq 2..6; ring keeps 4..6
    const got: RuntimeEvent[] = [];
    state.events.subscribe((e) => got.push(e), { since: 1, filter: { types: ["controller.transition"] } });
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ type: "stream.gap", seq: 3, data: { from: 2, to: 3 } });

    const all: number[] = [];
    state.events.subscribe((e) => all.push(e.type === "stream.gap" ? -e.data.from : e.seq), { since: 0 });
    expect(all).toEqual([-1, 4, 5, 6]);
    a.write("live");
    expect(all).toEqual([-1, 4, 5, 6, 7]);

    // Within the ring: no gap.
    const near: string[] = [];
    state.events.subscribe((e) => near.push(e.type), { since: 4 });
    expect(near).toEqual(["store.written", "store.written", "store.written"]);
  });

  it("history older than the ring starts with stream.gap", async () => {
    const state = createState({ retain: 2 });
    const a = new TestStore(state, "a");
    a.write("1");
    a.write("2");
    a.write("3"); // seq 1..4; ring keeps 3..4
    const h = await state.events.history({ after: 0, limit: 10 });
    expect(h.map((e) => e.type)).toEqual(["stream.gap", "store.written", "store.written"]);
    expect(h[0]?.data).toEqual({ from: 1, to: 2 });
    expect((await state.events.history({ after: 2, limit: 10 })).map((e) => e.seq)).toEqual([3, 4]);
    expect(await state.events.history({ after: 0, limit: 1 })).toHaveLength(1);
  });

  it("a throwing sink is reported and does not half-commit", () => {
    const errors: unknown[] = [];
    const boom = new Error("disk full");
    const state = createState({ sink: () => { throw boom; }, onError: (e) => errors.push(e) });
    const seen: number[] = [];
    state.events.subscribe((e) => seen.push(e.seq));
    const s = new TestStore(state, "a");
    s.write("x");
    expect(s.inspect().detail.keys).toBe(1);
    expect(state.getSnapshot().seq).toBe(2);
    expect(seen).toEqual([1, 2]);
    expect(errors).toEqual([boom, boom]);
  });

  it("listener errors go to onError, never rethrown; other listeners still run", () => {
    const errors: unknown[] = [];
    const state = createState({ onError: (e) => errors.push(e) });
    const s = new TestStore(state, "a");
    const bad = new Error("listener");
    const order: string[] = [];
    state.subscribe(() => { throw bad; });
    state.subscribe(() => order.push("state"));
    s.observe(() => { throw bad; });
    state.events.subscribe(() => { throw bad; });
    state.events.subscribe(() => order.push("event"));
    s.write("x");
    expect(order).toEqual(["state", "event"]);
    expect(errors).toEqual([bad, bad, bad]);
  });

  it("snapshots and the runtime view are read-only", () => {
    const state = createState();
    const s = new TestStore(state, "a");
    const first = s.inspect();
    expect(Object.isFrozen(first)).toBe(true);
    s.write("x");
    expect(Object.isFrozen(s.inspect())).toBe(true);
    const rt = state.getSnapshot();
    expect(Object.isFrozen(rt)).toBe(true);
    expect(() => {
      (rt as { seq: number }).seq = 0;
    }).toThrow(TypeError);
    const controllers = rt.controllers as Map<string, unknown>;
    expect(() => controllers.set("store:z", {})).toThrow(TypeError);
    expect(() => controllers.delete("store:a")).toThrow(TypeError);
    expect(() => controllers.clear()).toThrow(TypeError);
    expect(rt.controllers.size).toBe(1);
    expect([...rt.controllers.keys()]).toEqual(["store:a"]);
    expect(rt.controllers.get("store:a")).toBe(s.inspect());
    const event = state.events.tail(1)[0]!;
    expect(Object.isFrozen(event)).toBe(true);
  });

  it("sink mirrors committed events", () => {
    const sunk: number[] = [];
    const state = createState({ sink: (events) => sunk.push(...events.map((e) => e.seq)) });
    const s = new TestStore(state, "a");
    s.write("x");
    expect(sunk).toEqual([1, 2]);
  });

  it("startSeq continues a previous session's seq space", async () => {
    const sunk: number[] = [];
    const state = createState({ startSeq: 41, sink: (events) => sunk.push(...events.map((e) => e.seq)) });
    expect(state.events.seq()).toBe(41);
    const s = new TestStore(state, "a");
    expect(s.inspect().seq).toBe(42);
    s.write("x");
    expect(sunk).toEqual([42, 43]);
    expect(state.events.tail(10).map((e) => e.seq)).toEqual([42, 43]);
    // In memory, 1..41 belong to the previous session: a stream.gap stands for them.
    expect((await state.events.history({ after: 0, limit: 10 })).map((e) => [e.type, e.seq])).toEqual([
      ["stream.gap", 41],
      ["controller.registered", 42],
      ["store.written", 43],
    ]);
  });

  it("rebase jumps the next seq forward, never back; pre-open events are re-stamped above it and sunk again", () => {
    const sunk: number[] = [];
    const state = createState({ sink: (events) => sunk.push(...events.map((e) => e.seq)) });
    const s = new TestStore(state, "a");
    state.rebase(40);
    s.write("x");
    state.rebase(5);
    s.write("y");
    // 1 is the pre-open registration; rebase re-stamps it as 41 (and sinks it), so nothing is lost.
    expect(sunk).toEqual([1, 41, 42, 43]);
    expect(state.events.tail(10).map((e) => [e.type, e.seq])).toEqual([
      ["controller.registered", 41],
      ["store.written", 42],
      ["store.written", 43],
    ]);
  });

  it("R1: rebase keeps pre-open events in the ring, never redelivers to subscribers", async () => {
    const sunk: RuntimeEvent[][] = [];
    const state = createState({ sink: (events) => sunk.push([...events]) });
    const seen: number[] = [];
    state.events.subscribe((e) => seen.push(e.seq), { since: 0 });
    const a = new TestStore(state, "a");
    const b = new TestStore(state, "b");
    a.write("k");
    expect(seen).toEqual([1, 2, 3]);
    state.rebase(3); // max < N: a previous session persisted 1..3
    expect(sunk.at(-1)!.map((e) => e.seq)).toEqual([4, 5, 6]);
    expect(sunk.at(-1)!.map((e) => e.type)).toEqual(["controller.registered", "controller.registered", "store.written"]);
    expect(state.events.seq()).toBe(6);
    expect(state.getSnapshot().seq).toBe(6);
    b.write("j");
    expect(b.inspect().seq).toBe(7);
    expect(seen).toEqual([1, 2, 3, 7]);
    expect((await state.events.history({ after: 3, limit: 10 })).map((e) => e.seq)).toEqual([4, 5, 6, 7]);
    // A later subscriber replays the re-stamped copies, in order.
    const late: number[] = [];
    state.events.subscribe((e) => late.push(e.seq), { since: 3 });
    expect(late).toEqual([4, 5, 6, 7]);
  });

  it("R3: a non-finite startSeq or rebase is ignored", () => {
    for (const startSeq of [Number.NaN, Infinity, -Infinity]) {
      const state = createState({ startSeq });
      expect(state.events.seq()).toBe(0);
      state.rebase(Number.NaN);
      state.rebase(Infinity);
      expect(new TestStore(state, "a").inspect().seq).toBe(1);
    }
  });
  it("a terminal id may be re-registered: rev continues, one ordered stream", async () => {
    const state = createState();
    const runtime: number[] = [];
    state.subscribe((r) => runtime.push(r.seq));
    const first = new TestStore(state, "a");
    await first.start();
    await first.cancel();
    const old = first.inspect();
    expect(old.status).toBe("cancelled");
    const second = new TestStore(state, "a");
    const snap = second.inspect();
    expect(snap.status).toBe("idle");
    expect(snap.rev).toBe(old.rev + 1);
    expect(state.get("store:a")).toBe(second);
    expect(state.getSnapshot().controllers.get("store:a")).toBe(snap);
    expect(state.list("store")).toHaveLength(1);
    const events = state.events.tail(20, { source: "store:a" });
    expect(events.map((e) => e.type).at(-1)).toBe("controller.registered");
    events.forEach((e, i) => i > 0 && expect(e.seq).toBeGreaterThan(events[i - 1]!.seq));
    second.write("k");
    expect(second.inspect().rev).toBe(snap.rev + 1);
    runtime.forEach((seq, i) => i > 0 && expect(seq).toBeGreaterThanOrEqual(runtime[i - 1]!));
  });

  it("re-registering a non-terminal id still throws", async () => {
    const state = createState();
    const a = new TestStore(state, "a");
    expect(() => new TestStore(state, "a")).toThrow(/already registered/);
    await a.start();
    expect(() => new TestStore(state, "a")).toThrow(/already registered/);
    expect(state.get("store:a")).toBe(a);
  });

  it("store.opened is a committable event", () => {
    const state = createState();
    const s = new TestStore(state, "a");
    s.opened(3, 12);
    expect(state.events.tail(1)[0]).toMatchObject({ type: "store.opened", source: "store:a", data: { ns: "a", keys: 3, bytes: 12 } });
  });

  it("re-register keeps observers subscribed by id", async () => {
    const state = createState();
    const first = new TestStore(state, "a");
    const seen: string[] = [];
    state.observe("store:a", (snap) => seen.push(snap.status));
    await first.cancel();
    const second = new TestStore(state, "a");
    await second.start();
    expect(seen).toEqual(["cancelled", "running"]);
  });

  it("job.skipped, job.updated and request.progress are committable", () => {
    const state = createState();
    const s = new TestStore(state, "a");
    state.commit(s.id, {}, [
      { type: "job.skipped", data: { job: "refresh", scheduledFor: 60_000 } },
      { type: "job.updated", data: { job: "refresh", schedule: "0 * * * *", catchUp: { max: 2 }, timeoutMs: 5_000 } },
      { type: "request.progress", data: { bytes: 1024, phase: "body" } },
    ]);
    expect(state.events.tail(3).map((e) => [e.type, e.data])).toEqual([
      ["job.skipped", { job: "refresh", scheduledFor: 60_000 }],
      ["job.updated", { job: "refresh", schedule: "0 * * * *", catchUp: { max: 2 }, timeoutMs: 5_000 }],
      ["request.progress", { bytes: 1024, phase: "body" }],
    ]);
  });
});
