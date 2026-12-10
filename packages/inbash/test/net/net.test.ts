import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { envelope } from "../../src/core/ops.ts";
import { NetError } from "../../src/runtime/network.ts";
import type { Request } from "../../src/runtime/network.ts";
import { handleGuestFetch, matchesHost, parseGuestFetch } from "../../src/runtime/net/index.ts";
import { rig, sleep, startServer, until } from "./helpers.ts";
import type { Rig, TestServer } from "./helpers.ts";

let server: TestServer;
let r: Rig;

beforeEach(async () => {
  server = await startServer();
  r = await rig({ allow: ["127.0.0.1"], guest: ["127.0.0.1"] });
});

afterEach(async () => {
  for (const req of r.net.list()) if (!["succeeded", "failed", "cancelled"].includes(req.inspect().status)) await req.cancel().catch(() => {});
  await server.close();
  await r.db.close();
});

const rejection = async (req: PromiseLike<unknown>): Promise<unknown> => {
  try {
    await req;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
};

describe("policy", () => {
  it("matches host patterns", () => {
    const self = "https://app.example.com";
    expect(matchesHost(new URL("https://app.example.com/x"), "self", self)).toBe(true);
    expect(matchesHost(new URL("https://api.example.com/x"), "self", self)).toBe(false);
    expect(matchesHost(new URL("https://a.b.flyaux.com/"), "*.flyaux.com", self)).toBe(true);
    expect(matchesHost(new URL("https://flyaux.com/"), "*.flyaux.com", self)).toBe(false);
    expect(matchesHost(new URL("http://127.0.0.1:81/"), "127.0.0.1:81", self)).toBe(true);
    expect(matchesHost(new URL("http://127.0.0.1:82/"), "127.0.0.1:81", self)).toBe(false);
    expect(matchesHost(new URL("http://x/"), "self", undefined)).toBe(false);
  });

  it("allows a listed host and records the lifecycle as events", async () => {
    const req = r.net.fetch(`${server.origin}/hello`);
    const res = await req;
    expect(res).toMatchObject({ status: 200, body: "hello", ok: true, cache: "bypass" });
    expect(res.text()).toBe("hello");
    expect(req.inspect()).toMatchObject({ status: "succeeded", detail: { phase: "done", httpStatus: 200, bytes: 5, origin: "host", blockedBy: null } });
    const types = r.state.events.tail(100).map((e) => e.type);
    expect(types).toContain("op.dispatched");
    expect(types).toContain("request.sent");
    expect(types).toContain("request.response");
    const op = r.state.events.tail(100).find((e) => e.type === "op.dispatched");
    expect(op?.type === "op.dispatched" && op.data.envelope.op.op).toBe("net.fetch");
  });

  it("denies an unlisted host: failed, blockedBy, NetError(blocked), nothing sent", async () => {
    r.net.setPolicy({ allow: ["api.example.com"] });
    const req = r.net.fetch(`${server.origin}/hello`);
    const error = await rejection(req);
    expect(error).toBeInstanceOf(NetError);
    expect((error as NetError).code).toBe("blocked");
    expect(req.inspect().status).toBe("failed");
    expect(req.inspect().detail.blockedBy).toMatch(/allow/);
    expect(req.inspect().error?.code).toBe("blocked");
    expect(server.hits("/hello")).toBe(0);
    expect(r.state.events.tail(50).some((e) => e.type === "request.blocked")).toBe(true);
  });

  it("guest requests use the guest list, not the host list", async () => {
    r.net.setPolicy({ allow: ["127.0.0.1"], guest: [] });
    const result = await r.dispatch(envelope({ op: "net.fetch", spec: { url: `${server.origin}/hello` } }, "guest:p1"));
    const req = r.state.get(result.target!) as unknown as Request;
    expect(((await rejection(req)) as NetError).code).toBe("blocked");
    expect(req.inspect().detail).toMatchObject({ origin: "guest", blockedBy: expect.stringMatching(/guest/) });

    r.net.setPolicy({ allow: [], guest: ["127.0.0.1"] });
    expect(((await rejection(r.net.fetch(`${server.origin}/hello`))) as NetError).code).toBe("blocked");
    const ok = await r.dispatch(envelope({ op: "net.fetch", spec: { url: `${server.origin}/hello` } }, "guest:p1"));
    expect((await (r.state.get(ok.target!) as unknown as Request)).status).toBe(200);
  });

  it("strips Authorization and Cookie from guest requests only", async () => {
    const headers: [string, string][] = [
      ["Authorization", "Bearer secret"],
      ["Cookie", "sid=1"],
      ["Proxy-Authorization", "x"],
      ["X-Keep", "yes"],
    ];
    const spec = { url: `${server.origin}/echo`, method: "POST" as const, headers, body: "hi" };
    const guest = await r.dispatch(envelope({ op: "net.fetch", spec }, "guest:p1"));
    const res = await (r.state.get(guest.target!) as unknown as Request);
    const echoed = res.json<{ headers: Record<string, string>; body: string }>();
    expect(echoed.headers["authorization"]).toBeUndefined();
    expect(echoed.headers["cookie"]).toBeUndefined();
    expect(echoed.headers["proxy-authorization"]).toBeUndefined();
    expect(echoed.headers["x-keep"]).toBe("yes");
    expect(echoed.body).toBe("hi");

    const host = await r.net.fetch(spec);
    expect(host.json<{ headers: Record<string, string> }>().headers["authorization"]).toBe("Bearer secret");
  });

  it("requires an explicit list in Node: default policy (self) blocks everything", async () => {
    r.net.setPolicy({ allow: ["self"] });
    expect(((await rejection(r.net.fetch(`${server.origin}/hello`))) as NetError).code).toBe("blocked");
  });
});

describe("dedup", () => {
  it("two identical GETs: one upstream hit, both resolve", async () => {
    const a = r.net.fetch(`${server.origin}/slow`);
    const b = r.net.fetch(`${server.origin}/slow`);
    const [ra, rb] = await Promise.all([a, b]);
    expect(server.hits("/slow")).toBe(1);
    expect(ra.body).toBe("slow");
    expect(rb.body).toBe("slow");
    expect([ra.cache, rb.cache].sort()).toEqual(["bypass", "coalesced"]);
    expect(b.inspect().detail.cache).toBe("coalesced");
  });

  it("cancel one of two coalesced: the other still resolves", async () => {
    const a = r.net.fetch(`${server.origin}/slow`);
    const b = r.net.fetch(`${server.origin}/slow`);
    await until(() => server.hits("/slow") === 1);
    await a.cancel();
    expect(a.inspect().status).toBe("cancelled");
    expect(((await rejection(a)) as NetError).code).toBe("aborted");
    expect((await b).body).toBe("slow");
    expect(server.closed).toEqual([]);
  });

  it("cancel both coalesced: the upstream fetch is aborted (server sees close)", async () => {
    const a = r.net.fetch(`${server.origin}/hang`);
    const b = r.net.fetch(`${server.origin}/hang`);
    await until(() => server.hits("/hang") === 1);
    await sleep(20);
    await a.cancel();
    await sleep(50);
    expect(server.closed).toEqual([]);
    await b.cancel();
    await until(() => server.closed.includes("/hang"));
    expect(server.hits("/hang")).toBe(1);
  });

  it("does not coalesce POSTs", async () => {
    await Promise.all([r.net.fetch({ url: `${server.origin}/echo`, method: "POST", body: "1" }), r.net.fetch({ url: `${server.origin}/echo`, method: "POST", body: "1" })]);
    expect(server.hits("/echo")).toBe(2);
  });
});

describe("hold and release", () => {
  it("hold before dispatch: not sent until resume", async () => {
    const req = r.net.fetch(`${server.origin}/hello`, { start: false });
    expect(req.inspect().status).toBe("idle");
    await req.start();
    await req.pause();
    expect(req.inspect()).toMatchObject({ status: "paused", detail: { phase: "queued" } });
    await sleep(60);
    expect(server.hits("/hello")).toBe(0);
    await req.resume();
    expect((await req).body).toBe("hello");
    expect(server.hits("/hello")).toBe(1);
  });

  it("hold during a slow streamed body: bytes stop growing, resume completes", async () => {
    const req = r.net.fetch(`${server.origin}/stream`);
    await until(() => req.inspect().detail.bytes >= 2048);
    await req.pause();
    await sleep(30);
    const held = req.inspect().detail.bytes;
    await sleep(150);
    expect(req.inspect().detail.bytes).toBe(held);
    expect(held).toBeLessThan(30 * 1024);
    await req.resume();
    const res = await req;
    expect(res.body.length).toBe(30 * 1024);
    expect(req.inspect().detail).toMatchObject({ bytes: 30 * 1024, phase: "done" });
  });
});

describe("cache", () => {
  it("ttl: second GET is a hit until the injected clock passes ttl", async () => {
    const url = `${server.origin}/counter`;
    expect(await r.net.fetch(url, { cache: { ttl: 10 } })).toMatchObject({ body: "v1", cache: "miss" });
    const hit = r.net.fetch(url, { cache: { ttl: 10 } });
    expect(await hit).toMatchObject({ body: "v1", cache: "hit", status: 200 });
    expect(hit.inspect().detail.cache).toBe("hit");
    expect(server.hits("/counter")).toBe(1);
    r.clock.now += 11_000;
    expect(await r.net.fetch(url, { cache: { ttl: 10 } })).toMatchObject({ body: "v2", cache: "miss" });
    expect(server.hits("/counter")).toBe(2);
    expect((await r.db.kvList("__net")).length).toBe(1);
  });

  it("stale-while-revalidate: returns stale, refreshes in the background", async () => {
    const url = `${server.origin}/counter`;
    const cache = { ttl: 10, staleWhileRevalidate: 60 };
    expect(await r.net.fetch(url, { cache })).toMatchObject({ body: "v1", cache: "miss" });
    r.clock.now += 15_000;
    expect(await r.net.fetch(url, { cache })).toMatchObject({ body: "v1", cache: "stale" });
    await until(() => server.hits("/counter") === 2);
    await until(() => r.net.list().every((q) => q.inspect().status === "succeeded"));
    expect(await r.net.fetch(url, { cache })).toMatchObject({ body: "v2", cache: "hit" });
    r.clock.now += 80_000;
    expect(await r.net.fetch(url, { cache })).toMatchObject({ body: "v3", cache: "miss" });
  });
});

describe("errors", () => {
  it("connection refused surfaces as NetError(network) with the CORS explanation", async () => {
    const url = `${server.origin}/hello`;
    await server.close();
    const error = await rejection(r.net.fetch(url));
    expect((error as NetError).code).toBe("network");
    expect((error as NetError).message).toMatch(/CORS/);
    server = await startServer();
  });

  it("timeoutMs aborts with NetError(timeout)", async () => {
    const req = r.net.fetch(`${server.origin}/hang`, { timeoutMs: 50 });
    expect(((await rejection(req)) as NetError).code).toBe("timeout");
    expect(req.inspect().status).toBe("failed");
  });
});

describe("guest RPC: inbash fetch", () => {
  it("parses argv", () => {
    expect(parseGuestFetch(["fetch", "http://h/x", "-X", "POST", "-H", "a: b", "-H", "c:d", "--data", "@-"], "body")).toEqual({
      url: "http://h/x",
      method: "POST",
      headers: [
        ["a", "b"],
        ["c", "d"],
      ],
      body: "body",
    });
    expect(parseGuestFetch(["http://h/x"])).toEqual({ url: "http://h/x" });
    expect(() => parseGuestFetch(["fetch"])).toThrow(/usage/);
    expect(() => parseGuestFetch(["fetch", "u", "-X", "BREW"])).toThrow(/method/);
  });

  it("round-trips through dispatch with origin guest:<pid> to a result frame", async () => {
    const frame = await handleGuestFetch(r.net, "p7", ["fetch", `${server.origin}/echo`, "-X", "PUT", "-H", "Authorization: x", "-H", "X-A: 1", "--data", "@-"], new TextEncoder().encode("ünï"));
    expect(frame.ok).toBe(true);
    if (!frame.ok) return;
    expect(frame.status).toBe(201);
    expect(frame.headers.find(([k]) => k === "content-type")?.[1]).toBe("application/json");
    const body = JSON.parse(Buffer.from(frame.body, "base64").toString("utf8")) as { method: string; headers: Record<string, string>; body: string };
    expect(body).toMatchObject({ method: "PUT", body: "ünï" });
    expect(body.headers["authorization"]).toBeUndefined();
    expect(body.headers["x-a"]).toBe("1");
    const op = r.state.events.tail(100).find((e) => e.type === "op.dispatched");
    expect(op?.type === "op.dispatched" && op.data.envelope.origin).toBe("guest:p7");
  });

  it("returns an error frame when blocked or malformed", async () => {
    r.net.setPolicy({ allow: ["127.0.0.1"], guest: [] });
    expect(await handleGuestFetch(r.net, "p7", ["fetch", `${server.origin}/hello`])).toMatchObject({ ok: false, code: "blocked" });
    expect(await handleGuestFetch(r.net, "p7", ["fetch"])).toMatchObject({ ok: false, code: "usage" });
    expect(server.hits("/hello")).toBe(0);
  });
});
