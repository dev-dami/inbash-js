import { describe, expect, it } from "vitest";
import { argv } from "../../src/core/command.ts";
import { createDispatch, envelope, isGrants, isOp } from "../../src/core/ops.ts";
import type { Op, OpHandlers } from "../../src/core/ops.ts";
import { createState } from "../../src/core/state.ts";
import { TestStore } from "./helpers.ts";

const exec: Op = { op: "exec", spec: { command: argv("echo", "hi") } };

function handlers(overrides: Partial<OpHandlers> = {}): OpHandlers {
  const none = (): null => null;
  return {
    exec: () => "process:1",
    "cron.register": none,
    "cron.run": none,
    "store.set": none,
    "store.delete": none,
    "store.clear": none,
    "net.fetch": none,
    control: (op) => op.target,
    ...overrides,
  };
}

describe("ops", () => {
  it("isOp accepts every op shape and rejects junk", () => {
    const good: Op[] = [
      exec,
      { op: "cron.register", spec: { id: "refresh", schedule: "*/5 * * * *", command: argv("true") } },
      { op: "cron.register", spec: { id: "refresh", schedule: "*/5 * * * *", command: argv("true") }, start: false },
      { op: "exec", spec: { command: argv("true"), parent: "job:refresh" } },
      { op: "cron.run", id: "refresh" },
      { op: "store.set", ns: "a", key: "k", value: { x: [1, "two", null, true] }, ttl: 5 },
      { op: "store.set", ns: "a", key: "k", value: 1, ifRev: 0 },
      { op: "store.set", ns: "a", key: "k", value: 1, ifRev: 7 },
      { op: "store.delete", ns: "a", key: "k" },
      { op: "store.clear", ns: "a" },
      { op: "net.fetch", spec: { url: "https://example.com", method: "POST", headers: [["a", "b"]], body: "{}" } },
      { op: "control", verb: "pause", target: "process:7", reason: "user" },
    ];
    for (const op of good) expect(isOp(JSON.parse(JSON.stringify(op)))).toBe(true);
    const bad: unknown[] = [
      null,
      { op: "nope" },
      { op: "exec", spec: { command: { kind: "argv", argv: [] } } },
      { op: "store.set", ns: "a", key: "k", value: () => 1 },
      { op: "store.set", ns: "a", key: "k", value: 1, ifRev: -1 },
      { op: "store.set", ns: "a", key: "k", value: 1, ifRev: 1.5 },
      { op: "store.set", ns: "a", key: "k", value: 1, ifRev: "2" },
      { op: "control", verb: "explode", target: "process:7" },
      { op: "exec", spec: { command: argv("true"), parent: "rocket:1" } },
      { op: "exec", spec: { command: argv("true"), parent: 7 } },
      { op: "cron.register", spec: { id: "refresh", schedule: "* * * * *", command: argv("true") }, start: "no" },
      { op: "cron.register", spec: { id: "refresh", schedule: "* * * * *", command: argv("true"), start: false } },
      { op: "control", verb: "start", target: "rocket:1" },
      { op: "net.fetch", spec: { url: "x", method: "BREW" } },
    ];
    for (const op of bad) expect(isOp(op)).toBe(false);
  });

  it("envelope wraps an op as JSON data", () => {
    const env = envelope(exec, "cron:refresh", 42);
    expect(env).toMatchObject({ v: 1, at: 42, origin: "cron:refresh", op: exec });
    expect(env.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(JSON.stringify(env))).toEqual(env);
  });

  it("dispatch logs op.dispatched, then runs the handler", async () => {
    const state = createState();
    new TestStore(state, "m");
    const dispatch = createDispatch(state, "store:m", handlers());
    const env = envelope(exec);
    const result = await dispatch(env);
    expect(result).toEqual({ envelope: env, target: "process:1" });
    expect(state.events.tail(1)[0]).toMatchObject({ type: "op.dispatched", source: "store:m", data: { envelope: env } });
    // Same envelope id again (a follower retrying): handled once.
    expect(await dispatch(env)).toBe(result);
    expect(state.events.tail(10).filter((e) => e.type === "op.dispatched")).toHaveLength(1);
  });

  it("invalid ops and handler failures are logged as op.rejected and reject", async () => {
    const state = createState();
    new TestStore(state, "m");
    const boom = Object.assign(new Error("nope"), { code: "frozen" });
    const dispatch = createDispatch(state, "store:m", handlers({ "store.clear": () => Promise.reject(boom) }));

    await expect(dispatch(envelope({ op: "cron.run" } as unknown as Op))).rejects.toMatchObject({ code: "bad-shape" });
    expect(state.events.tail(1)[0]).toMatchObject({ type: "op.rejected", data: { error: { code: "bad-shape" } } });

    await expect(dispatch(envelope({ op: "store.clear", ns: "a" }))).rejects.toBe(boom);
    expect(state.events.tail(2).map((e) => e.type)).toEqual(["op.dispatched", "op.rejected"]);
    expect(state.events.tail(1)[0]).toMatchObject({ data: { error: { name: "Error", code: "frozen", message: "nope" } } });
  });
});

describe("ops: trust and grants (SEC-b)", () => {
  const cmd = argv("true");
  it("exec and cron.register specs accept trust and grants", () => {
    expect(isOp({ op: "exec", spec: { command: cmd, trust: "app" } })).toBe(true);
    expect(isOp({ op: "exec", spec: { command: cmd, trust: "agent", grants: { store: ["flights"], net: ["https://api.example"], rate: 5 } } })).toBe(true);
    expect(isOp({ op: "cron.register", spec: { id: "j", schedule: "@every 30s", command: cmd, trust: "agent", grants: { store: [] } } })).toBe(true);
  });

  it("rejects bad trust and malformed grants", () => {
    expect(isOp({ op: "exec", spec: { command: cmd, trust: "root" } })).toBe(false);
    expect(isOp({ op: "exec", spec: { command: cmd, grants: { store: "flights" } } })).toBe(false);
    expect(isOp({ op: "exec", spec: { command: cmd, grants: { store: [1] } } })).toBe(false);
    expect(isOp({ op: "exec", spec: { command: cmd, grants: { fs: ["/"] } } })).toBe(false);
    expect(isOp({ op: "exec", spec: { command: cmd, grants: { net: ["https://api.example/path"] } } })).toBe(false);
    expect(isOp({ op: "exec", spec: { command: cmd, grants: { rate: 0 } } })).toBe(false);
    expect(isOp({ op: "cron.register", spec: { id: "j", schedule: "@every 30s", command: cmd, trust: "nobody" } })).toBe(false);
  });

  it("an envelope may carry the caller's trust and grants", async () => {
    const state = createState();
    new TestStore(state, "m");
    const dispatch = createDispatch(state, "store:m", handlers());
    const env = { ...envelope(exec, "guest:abc"), trust: "agent" as const, grants: { store: ["a"] } };
    await expect(dispatch(env)).resolves.toMatchObject({ envelope: { trust: "agent", grants: { store: ["a"] } } });
    await expect(dispatch({ ...envelope(exec), trust: "god" } as never)).rejects.toThrow(/trust/);
  });
});

describe("isGrants: reserved store namespaces (SEC-b F4)", () => {
  it("rejects namespaces starting with __ (internal: __net cache, outbox)", () => {
    expect(isGrants({ store: ["__net"] })).toBe(false);
    expect(isGrants({ store: ["ok", "__outbox"] })).toBe(false);
    expect(isGrants({ store: ["__"] })).toBe(false);
    expect(isGrants({ store: ["_one", "flights", "a__b"] })).toBe(true);
    expect(isOp({ op: "exec", spec: { command: "true", grants: { store: ["__net"] } } })).toBe(false);
  });
});
