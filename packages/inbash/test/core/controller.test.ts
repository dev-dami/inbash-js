import { describe, expect, it } from "vitest";
import { ControllerError, TRANSITIONS, availableVerbs, isTerminal } from "../../src/core/controller.ts";
import type { Status, Verb } from "../../src/core/controller.ts";
import { createState } from "../../src/core/state.ts";
import type { StateWriter } from "../../src/core/state.ts";
import { STORE_CAPS, TestStore, tick } from "./helpers.ts";

/** Counts effect runs; each effect waits a few ticks so verbs overlap. */
class SlowStore extends TestStore {
  readonly runs: Verb[] = [];
  protected override async effect(verb: Verb): Promise<void> {
    this.runs.push(verb);
    await tick();
    await tick();
  }
}

/** A child whose cancel effect throws. */
class BrokenStore extends TestStore {
  constructor(state: StateWriter, name: string, parent: `store:${string}`) {
    super(state, name, { parent });
  }
  protected override effect(verb: Verb): void {
    if (verb === "cancel") throw new Error(`${this.id} refused`);
  }
}

const VERBS: readonly Verb[] = ["start", "pause", "resume", "cancel"];
const STATUSES: readonly Status[] = ["idle", "running", "paused", "succeeded", "failed", "cancelled"];

async function inStatus(status: Status): Promise<TestStore> {
  const s = new TestStore(createState(), "x");
  if (status === "idle") return s;
  if (status === "cancelled") {
    await s.cancel();
    return s;
  }
  await s.start();
  if (status === "paused") await s.pause();
  if (status === "succeeded") s.succeed();
  if (status === "failed") s.fail();
  return s;
}

describe("ControllerMachine", () => {
  for (const status of STATUSES) {
    for (const verb of VERBS) {
      const legal = TRANSITIONS[verb].from.includes(status);
      it(`${verb} from ${status} ${legal ? "commits" : "rejects invalid-transition"}`, async () => {
        const s = await inStatus(status);
        expect(s.inspect().status).toBe(status);
        if (legal) {
          const snap = await s[verb]("why");
          expect(snap.status).toBe(TRANSITIONS[verb].to);
          // Resolved after commit: the snapshot and its event are already visible.
          expect(s.inspect()).toBe(snap);
          const last = s.log.tail(1)[0];
          expect(last?.seq).toBe(snap.seq);
          expect(last?.type).toBe("controller.transition");
          expect(last?.data).toEqual({ verb, from: status, to: TRANSITIONS[verb].to, reason: "why", error: null });
        } else {
          const before = s.inspect();
          await expect(s[verb]()).rejects.toMatchObject({ code: "invalid-transition", target: "store:x" });
          await expect(s[verb]()).rejects.toBeInstanceOf(ControllerError);
          expect(s.inspect()).toBe(before);
        }
      });
    }
  }

  it("cancel cascades to children; pause does not", async () => {
    const state = createState();
    const parent = new TestStore(state, "p");
    const a = new TestStore(state, "a", { parent: "store:p" });
    const b = new TestStore(state, "b", { parent: "store:p" });
    const grandchild = new TestStore(state, "g", { parent: "store:a" });
    const done = new TestStore(state, "d", { parent: "store:p" });
    await Promise.all([parent.start(), a.start(), b.start(), grandchild.start(), done.start()]);
    await b.pause();
    done.succeed();

    await parent.pause();
    expect([a, b, grandchild].map((c) => c.inspect().status)).toEqual(["running", "paused", "running"]);
    await parent.resume();

    const snap = await parent.cancel("stop");
    expect(snap.status).toBe("cancelled");
    expect([a, b, grandchild, done].map((c) => c.inspect().status)).toEqual(["cancelled", "cancelled", "cancelled", "succeeded"]);
  });

  it("two concurrent starts run the effect once; the second rejects invalid-transition at once", async () => {
    const s = new SlowStore(createState(), "c");
    const first = s.start();
    const second = s.start();
    await expect(second).rejects.toMatchObject({ code: "invalid-transition", target: "store:c" });
    expect(s.inspect().status).toBe("idle");
    expect((await first).status).toBe("running");
    expect(s.runs).toEqual(["start"]);
    expect(s.log.tail(10).filter((e) => e.type === "controller.transition")).toHaveLength(1);
  });

  it("two concurrent cancels run the effect once", async () => {
    const s = new SlowStore(createState(), "c");
    await s.start();
    const results = await Promise.allSettled([s.cancel("a"), s.cancel("b")]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect((results[1] as PromiseRejectedResult).reason).toMatchObject({ code: "invalid-transition" });
    expect(s.runs).toEqual(["start", "cancel"]);
    expect(s.inspect().status).toBe("cancelled");
    expect(s.log.tail(10).filter((e) => e.type === "controller.transition")).toHaveLength(2);
    // The slot frees once the verb settles.
    const t = new SlowStore(createState(), "t");
    await t.start();
    await t.pause();
    await t.resume();
    expect(t.runs).toEqual(["start", "pause", "resume"]);
  });

  it("cancel cascade: a throwing child does not stop siblings; parent commits cancelled and reports the error", async () => {
    const state = createState();
    const parent = new TestStore(state, "p");
    const bad = new BrokenStore(state, "bad", "store:p");
    const ok = new TestStore(state, "ok", { parent: "store:p" });
    await Promise.all([parent.start(), bad.start(), ok.start()]);

    const snap = await parent.cancel("stop");
    expect(snap.status).toBe("cancelled");
    expect(ok.inspect().status).toBe("cancelled");
    expect(bad.inspect().status).toBe("running");
    expect(snap.error).toMatchObject({ code: "cascade" });
    expect(snap.error?.message).toContain("store:bad refused");
    const last = parent.log.tail(1)[0];
    expect(last).toMatchObject({ source: "store:p", type: "controller.transition", data: { verb: "cancel", to: "cancelled" } });
    expect(last?.data).toHaveProperty("error", snap.error);
  });

  it("snapshots are frozen", async () => {
    const s = new TestStore(createState(), "f");
    const snap = await s.start();
    expect(Object.isFrozen(snap)).toBe(true);
    expect(() => {
      (snap as { status: Status }).status = "failed";
    }).toThrow(TypeError);
    expect(s.inspect().status).toBe("running");
  });

  it("unsupported verbs reject unsupported", async () => {
    const s = new TestStore(createState(), "u", { caps: { ...STORE_CAPS, pause: false } });
    await s.start();
    await expect(s.pause()).rejects.toMatchObject({ code: "unsupported" });
    expect(availableVerbs(s)).toEqual(["cancel"]);
  });

  it("finish is final and ignored once terminal", async () => {
    const s = await inStatus("cancelled");
    s.succeed();
    expect(s.inspect().status).toBe("cancelled");
  });

  it("observe and inspect are bound", async () => {
    const s = new TestStore(createState(), "o");
    const { observe, inspect } = s;
    const seen: Status[] = [];
    const off = observe((snap) => seen.push(snap.status));
    await s.start();
    expect(inspect().status).toBe("running");
    off();
    await s.cancel();
    expect(seen).toEqual(["running"]);
  });

  it("isTerminal and availableVerbs follow TRANSITIONS", async () => {
    expect(STATUSES.filter(isTerminal)).toEqual(["succeeded", "failed", "cancelled"]);
    expect(availableVerbs(await inStatus("idle"))).toEqual(["start", "cancel"]);
    expect(availableVerbs(await inStatus("paused"))).toEqual(["resume", "cancel"]);
    expect(availableVerbs(await inStatus("failed"))).toEqual([]);
  });
});
