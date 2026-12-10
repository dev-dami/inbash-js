import { describe, expect, it } from "vitest";
import { ControllerError, TRANSITIONS, availableVerbs, isTerminal } from "../../src/core/controller.ts";
import type { Status, Verb } from "../../src/core/controller.ts";
import { createState } from "../../src/core/state.ts";
import { STORE_CAPS, TestStore } from "./helpers.ts";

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
