/**
 * SEC-b F1: an agent's `grants.net` holds on every redirect hop, not just the first URL.
 * The gateway's guest allowlist is necessary but not sufficient for agent requests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGuestRpc } from "../../src/runtime/assemble/guest-rpc.ts";
import type { NetError, Request } from "../../src/runtime/network.ts";
import { rig, startServer } from "./helpers.ts";
import type { Rig, TestServer } from "./helpers.ts";

let a: TestServer;
let b: TestServer;
let c: TestServer;
let r: Rig;

beforeEach(async () => {
  a = await startServer();
  b = await startServer();
  c = await startServer();
  // Every server is on the guest allowlist: only the grant can stop the hop.
  r = await rig({ allow: ["127.0.0.1"], guest: ["127.0.0.1"] });
});

afterEach(async () => {
  for (const req of r.net.list()) if (!["succeeded", "failed", "cancelled"].includes(req.inspect().status)) await req.cancel().catch(() => {});
  await a.close();
  await b.close();
  await c.close();
  await r.db.close();
});

const rejection = async (req: PromiseLike<unknown>): Promise<NetError> => {
  try {
    await req;
  } catch (error) {
    return error as NetError;
  }
  throw new Error("expected a rejection");
};

const to = (from: TestServer, target: TestServer): string => `${from.origin}/redirect?to=${encodeURIComponent(`${target.origin}/hello`)}`;

describe("grants.net on redirect hops (gateway)", () => {
  it("granted A 302 -> allowlisted but ungranted B: blocked by grant, B receives nothing", async () => {
    const req = r.net.submit({ url: to(a, b) }, "guest:p1", true, { allowOrigins: [a.origin] });
    const error = await rejection(req);
    expect(error.code).toBe("blocked");
    expect(req.inspect().detail.blockedBy).toBe("grant");
    expect(b.seen.length).toBe(0);
    expect(a.hits("/redirect")).toBe(1);
    expect(r.state.events.tail(100).some((e) => e.type === "request.blocked")).toBe(true);
  });

  it("granted A 302 -> granted C: followed", async () => {
    const res = await r.net.submit({ url: to(a, c) }, "guest:p1", true, { allowOrigins: [a.origin, c.origin] });
    expect(res).toMatchObject({ status: 200, body: "hello", url: `${c.origin}/hello` });
    expect(c.hits("/hello")).toBe(1);
  });

  it("an ungranted first URL is blocked by grant before anything is sent", async () => {
    const req = r.net.submit({ url: `${b.origin}/hello` }, "guest:p1", true, { allowOrigins: [a.origin] });
    expect((await rejection(req)).code).toBe("blocked");
    expect(req.inspect().detail.blockedBy).toBe("grant");
    expect(b.seen.length).toBe(0);
  });

  it("a granted request never joins a flight or cache entry of a wider grant", async () => {
    const wide = r.net.submit({ url: to(a, b), cache: { ttl: 60_000 } }, "guest:p1", true, { allowOrigins: [a.origin, b.origin] });
    const narrow = r.net.submit({ url: to(a, b), cache: { ttl: 60_000 } }, "guest:p2", true, { allowOrigins: [a.origin] });
    expect(await wide).toMatchObject({ status: 200 });
    expect((await rejection(narrow)).code).toBe("blocked");
    const again = r.net.submit({ url: to(a, b), cache: { ttl: 60_000 } }, "guest:p2", true, { allowOrigins: [a.origin] });
    expect((await rejection(again)).code).toBe("blocked");
  });

  it("without allowOrigins (app/host callers) the allowlist alone decides", async () => {
    const res = await r.net.submit({ url: to(a, b) }, "guest:p1");
    expect(res).toMatchObject({ status: 200, body: "hello" });
  });
});

describe("grants.net on redirect hops (guest RPC -> real gateway)", () => {
  const router = () => createGuestRpc({ store: { guestRpc: vi.fn() }, net: r.net, state: r.state as never, source: "machine:main" });

  it("an agent granted A only cannot reach B through A's redirect", async () => {
    const caller = { processId: "process:x" as const, trust: "agent" as const, grants: { net: [a.origin] } };
    const result = await router()("process:x", { call: "net.fetch", url: to(a, b), method: "GET", headers: [] }, caller).catch((e: NetError) => e);
    expect((result as NetError).code).toBe("blocked");
    expect(b.seen.length).toBe(0);
    const blocked = (r.net.list() as readonly Request[]).find((q) => q.inspect().detail.blockedBy === "grant");
    expect(blocked).toBeDefined();
  });

  it("an agent granted A and C follows A -> C", async () => {
    const caller = { processId: "process:y" as const, trust: "agent" as const, grants: { net: [a.origin, c.origin] } };
    const result = await router()("process:y", { call: "net.fetch", url: to(a, c), method: "GET", headers: [] }, caller);
    expect(result).toMatchObject({ ok: true, value: { status: 200, body: "hello" } });
  });
});
