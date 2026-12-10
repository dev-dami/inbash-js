import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { envelope } from "../../src/core/ops.ts";
import { NetError } from "../../src/runtime/network.ts";
import type { Request } from "../../src/runtime/network.ts";
import { checkPolicy, handleGuestFetch, matchesHost } from "../../src/runtime/net/index.ts";
import { rig, sleep, startServer, until } from "./helpers.ts";
import type { Rig, TestServer } from "./helpers.ts";

let server: TestServer;
let evil: TestServer;
let r: Rig;
const port = (s: TestServer): string => new URL(s.origin).port;

beforeEach(async () => {
  server = await startServer();
  evil = await startServer();
  r = await rig({ allow: [`127.0.0.1:${port(server)}`], guest: [`127.0.0.1:${port(server)}`] });
});

afterEach(async () => {
  for (const req of r.net.list()) if (!["succeeded", "failed", "cancelled"].includes(req.inspect().status)) await req.cancel().catch(() => {});
  await server.close();
  await evil.close();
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

/** Boxed: an async function returning the (thenable) Request would adopt it. */
const guestFetch = async (spec: Parameters<Rig["net"]["fetch"]>[0] & object): Promise<{ req: Request }> => {
  const result = await r.dispatch(envelope({ op: "net.fetch", spec }, "guest:p1"));
  return { req: r.state.get(result.target!) as unknown as Request };
};

describe("R1 redirects", () => {
  it("follows an allowlisted 302 to an allowlisted target", async () => {
    const res = await r.net.fetch(`${server.origin}/redirect?to=${encodeURIComponent(`${server.origin}/hello`)}`);
    expect(res).toMatchObject({ status: 200, body: "hello", url: `${server.origin}/hello` });
  });

  it("blocks a 302 to a non-allowlisted host; that host receives nothing", async () => {
    const req = r.net.fetch(`${server.origin}/redirect?to=${encodeURIComponent(`${evil.origin}/hello`)}`);
    const error = await rejection(req);
    expect(error.code).toBe("blocked");
    expect(req.inspect().detail.blockedBy).toContain(`127.0.0.1:${port(evil)}`);
    expect(req.inspect().detail.blockedBy).toMatch(/redirect/);
    expect(evil.seen.length).toBe(0);
    expect(r.state.events.tail(100).some((e) => e.type === "request.blocked")).toBe(true);
  });

  it("guest redirect is checked against the guest list", async () => {
    r.net.setPolicy({ allow: [`127.0.0.1`], guest: [`127.0.0.1:${port(server)}`] });
    const { req } = await guestFetch({ url: `${server.origin}/redirect?to=${encodeURIComponent(`${evil.origin}/hello`)}` });
    expect((await rejection(req)).code).toBe("blocked");
    expect(evil.seen.length).toBe(0);
  });

  it("strips Authorization on a cross-origin hop even for host requests", async () => {
    r.net.setPolicy({ allow: ["127.0.0.1"] });
    const res = await r.net.fetch({ url: `${server.origin}/redirect?status=307&to=${encodeURIComponent(`${evil.origin}/echo`)}`, headers: [["Authorization", "Bearer s"], ["X-Keep", "1"]] });
    const echoed = res.json<{ headers: Record<string, string> }>();
    expect(echoed.headers["authorization"]).toBeUndefined();
    expect(echoed.headers["x-keep"]).toBe("1");
  });

  it("caps redirects at 5 hops", async () => {
    const error = await rejection(r.net.fetch(`${server.origin}/loop`));
    expect(error.code).toBe("network");
    expect(error.message).toMatch(/redirect/);
    expect(server.hits("/loop")).toBe(6);
  });

  it("fails closed on an opaque redirect (browser redirect: manual)", async () => {
    const fake = (async () => Object.defineProperty(new Response(null, { status: 200 }), "type", { value: "opaqueredirect" })) as typeof fetch;
    const r2 = await rig({ allow: ["127.0.0.1"] }, { fetch: fake });
    const error = await rejection(r2.net.fetch(`${server.origin}/hello`));
    expect(error.code).toBe("blocked");
    expect(error.message).toMatch(/browser/i);
    await r2.db.close();
  });
});

describe("R2 credentials", () => {
  const spy = (): { inits: RequestInit[]; fetch: typeof fetch } => {
    const inits: RequestInit[] = [];
    return { inits, fetch: ((input: string, init: RequestInit) => (inits.push(init), globalThis.fetch(input, init))) as typeof fetch };
  };

  it("guest and host default to omit; host include only when the policy says so; guest always omit", async () => {
    const s = spy();
    const r2 = await rig({ allow: ["127.0.0.1"], guest: ["127.0.0.1"] }, { fetch: s.fetch });
    await r2.net.fetch(`${server.origin}/hello`);
    await (async () => {
      const result = await r2.dispatch(envelope({ op: "net.fetch", spec: { url: `${server.origin}/counter` } }, "guest:p1"));
      await (r2.state.get(result.target!) as unknown as Request);
    })();
    expect(s.inits.map((i) => i.credentials)).toEqual(["omit", "omit"]);
    r2.net.setPolicy({ allow: ["127.0.0.1"], guest: ["127.0.0.1"], credentials: "include" });
    await r2.net.fetch(`${server.origin}/slow`);
    const result = await r2.dispatch(envelope({ op: "net.fetch", spec: { url: `${server.origin}/echo` } }, "guest:p1"));
    await (r2.state.get(result.target!) as unknown as Request);
    expect(s.inits.map((i) => i.credentials)).toEqual(["omit", "omit", "include", "omit"]);
    await r2.db.close();
  });
});

describe("R3 cache key", () => {
  it("two host GETs differing only in Authorization do not share an entry", async () => {
    const url = `${server.origin}/counter`;
    expect(await r.net.fetch(url, { cache: { ttl: 60 }, headers: [["Authorization", "a"]] })).toMatchObject({ body: "v1", cache: "miss" });
    expect(await r.net.fetch(url, { cache: { ttl: 60 }, headers: [["Authorization", "b"]] })).toMatchObject({ body: "v2", cache: "miss" });
    expect(await r.net.fetch(url, { cache: { ttl: 60 }, headers: [["Authorization", "a"]] })).toMatchObject({ body: "v1", cache: "hit" });
  });

  it("explicit keys are namespaced by URL origin", async () => {
    r.net.setPolicy({ allow: ["127.0.0.1"] });
    expect(await r.net.fetch(`${server.origin}/counter`, { cache: { ttl: 60, key: "k" } })).toMatchObject({ body: "v1", cache: "miss" });
    expect(await r.net.fetch(`${evil.origin}/hello`, { cache: { ttl: 60, key: "k" } })).toMatchObject({ body: "hello", cache: "miss" });
    expect(await r.net.fetch(`${server.origin}/counter?x`, { cache: { ttl: 60, key: "k" } })).toMatchObject({ body: "v1", cache: "hit" });
  });
});

describe("R4 body cap", () => {
  it("over maxBytes: aborts upstream, NetError(too-large), not cached", async () => {
    r.net.setPolicy({ ...r.net.policy(), maxBytes: 4096 });
    const req = r.net.fetch(`${server.origin}/stream`, { cache: { ttl: 60 } });
    const error = await rejection(req);
    expect(error.code).toBe("too-large");
    await until(() => server.closed.includes("/stream"));
    expect((await r.db.kvList("__net")).length).toBe(0);
  });

  it("defaults to 8 MiB (small bodies pass)", async () => {
    expect((await r.net.fetch(`${server.origin}/stream`)).body.length).toBe(30 * 1024);
  });
});

describe("R5 strip defaults", () => {
  it("stripFromGuest: [] still strips Cookie and Authorization; custom names are added", async () => {
    r.net.setPolicy({ ...r.net.policy(), stripFromGuest: ["x-secret"] });
    const { req } = await guestFetch({ url: `${server.origin}/echo`, headers: [["Cookie", "a=1"], ["Authorization", "x"], ["X-Secret", "s"], ["X-Keep", "k"]] });
    const h = (await req).json<{ headers: Record<string, string> }>().headers;
    expect(h).toMatchObject({ "x-keep": "k" });
    expect(h["cookie"] ?? h["authorization"] ?? h["x-secret"]).toBeUndefined();
    r.net.setPolicy({ ...r.net.policy(), stripFromGuest: [] });
    const { req: req2 } = await guestFetch({ url: `${server.origin}/echo`, headers: [["Cookie", "a=1"]] });
    expect((await req2).json<{ headers: Record<string, string> }>().headers["cookie"]).toBeUndefined();
  });
});

describe("R6 flight races", () => {
  it("a join right after the last waiter aborts gets a fresh flight", async () => {
    const a = r.net.fetch(`${server.origin}/slow`);
    await until(() => server.hits("/slow") === 1);
    void a.cancel();
    const b = r.net.fetch(`${server.origin}/slow`);
    expect((await b).body).toBe("slow");
    expect(server.hits("/slow")).toBe(2);
  });

  it("a join right after success gets a result, never hangs", async () => {
    const a = r.net.fetch(`${server.origin}/counter`, { cache: { ttl: 60 } });
    await a;
    const b = r.net.fetch(`${server.origin}/counter`, { cache: { ttl: 60 } });
    expect(await b).toMatchObject({ body: "v1", cache: "hit" });
    const c = r.net.fetch(`${server.origin}/hello`);
    const done = c.then(() => r.net.fetch(`${server.origin}/hello`));
    expect((await done).body).toBe("hello");
  });
});

describe("R7 timeout after the hold gate", () => {
  it("a request held mid-body does not time out while paused", async () => {
    const req = r.net.fetch(`${server.origin}/stream`, { timeoutMs: 1000 });
    await until(() => req.inspect().detail.bytes >= 2048);
    await req.pause();
    await sleep(1200);
    await req.resume();
    expect((await req).body.length).toBe(30 * 1024);
  });

  it("waiting for a concurrency slot does not count against the timeout", async () => {
    r.net.setPolicy({ ...r.net.policy(), maxConcurrent: 1 });
    const a = r.net.fetch(`${server.origin}/slow`);
    const b = r.net.fetch(`${server.origin}/hello`, { timeoutMs: 100 });
    expect((await a).body).toBe("slow");
    expect((await b).body).toBe("hello");
  });

  it("a held queued request does not time out", async () => {
    const req = r.net.fetch(`${server.origin}/hello`, { timeoutMs: 500, start: false });
    await req.start();
    await req.pause();
    await sleep(700);
    await req.resume();
    expect((await req).body).toBe("hello");
  });
});

describe("R8 host matching and private addresses", () => {
  it("normalises trailing dots and effective ports", () => {
    expect(matchesHost(new URL("https://example.com./x"), "example.com", undefined)).toBe(true);
    expect(matchesHost(new URL("https://example.com/x"), "example.com.", undefined)).toBe(true);
    expect(matchesHost(new URL("https://a.example.com./x"), "*.example.com", undefined)).toBe(true);
    expect(matchesHost(new URL("https://example.com/x"), "example.com:443", undefined)).toBe(true);
    expect(matchesHost(new URL("http://example.com/x"), "example.com:80", undefined)).toBe(true);
    expect(matchesHost(new URL("http://example.com/x"), "example.com:443", undefined)).toBe(false);
    expect(matchesHost(new URL("https://example.com/x"), "https://example.com:443", undefined)).toBe(true);
    expect(matchesHost(new URL("http://[::1]:8080/"), "[::1]:8080", undefined)).toBe(true);
  });

  it('"*" does not reach private or loopback addresses unless private: true or listed explicitly', () => {
    for (const url of ["http://127.0.0.1/", "http://127.9.9.9/", "http://10.1.2.3/", "http://172.16.0.1/", "http://172.31.255.255/", "http://192.168.1.1/", "http://169.254.169.254/", "http://[::1]/", "http://localhost/", "http://0x7f000001/"]) {
      const v = checkPolicy({ allow: ["*"] }, url, "host", undefined);
      expect(v.ok, url).toBe(false);
      if (!v.ok) expect(v.rule).toMatch(/private/);
      expect(checkPolicy({ allow: ["*"], private: true }, url, "host", undefined).ok, url).toBe(true);
    }
    expect(checkPolicy({ allow: ["*"] }, "http://172.32.0.1/", "host", undefined).ok).toBe(true);
    expect(checkPolicy({ allow: ["*"] }, "https://example.com/", "host", undefined).ok).toBe(true);
    expect(checkPolicy({ allow: ["127.0.0.1"] }, "http://127.0.0.1:9/", "host", undefined).ok).toBe(true);
    expect(checkPolicy({ allow: ["http://10.0.0.5:8080"] }, "http://10.0.0.5:8080/", "host", undefined).ok).toBe(true);
    expect(checkPolicy({ allow: ["*.internal"] }, "http://10.0.0.5/", "host", undefined).ok).toBe(false);
  });

  it("a redirect from an allowed host to a private address under * is blocked", async () => {
    r.net.setPolicy({ allow: [`127.0.0.1:${port(server)}`, "*"] });
    const req = r.net.fetch(`${server.origin}/redirect?to=${encodeURIComponent(`${evil.origin}/hello`)}`);
    expect((await rejection(req)).code).toBe("blocked");
    expect(evil.seen.length).toBe(0);
  });
});

describe("guest frame body is base64 of raw bytes", () => {
  it("round-trips binary", async () => {
    const frame = await handleGuestFetch(r.net, "p1", ["fetch", `${server.origin}/binary`]);
    expect(frame.ok).toBe(true);
    if (!frame.ok) return;
    expect([...Buffer.from(frame.body, "base64")]).toEqual(Array.from({ length: 256 }, (_, i) => i));
  });

  it("round-trips binary from the cache too", async () => {
    await r.net.fetch(`${server.origin}/binary`, { cache: { ttl: 60 } });
    const res = await r.net.fetch(`${server.origin}/binary`, { cache: { ttl: 60 } });
    expect(res.cache).toBe("hit");
    expect([...res.bytes()]).toEqual(Array.from({ length: 256 }, (_, i) => i));
  });
});
