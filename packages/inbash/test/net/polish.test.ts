import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NetError } from "../../src/runtime/network.ts";
import { checkPolicy, isPrivateHost } from "../../src/runtime/net/index.ts";
import { rig, startServer } from "./helpers.ts";
import type { Rig, TestServer } from "./helpers.ts";

let server: TestServer;
let r: Rig;

beforeEach(async () => {
  server = await startServer();
  r = await rig({ allow: ["127.0.0.1"] });
});

afterEach(async () => {
  await server.close();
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

describe("N-polish R1 more private ranges", () => {
  const priv = [
    "http://100.64.0.1/",
    "http://100.127.255.255/",
    "http://192.0.0.8/",
    "http://198.18.0.1/",
    "http://198.19.255.255/",
    "http://224.0.0.1/",
    "http://239.255.255.250/",
    "http://240.0.0.1/",
    "http://255.255.255.255/",
    "http://[::7f00:1]/",
    "http://[::127.0.0.1]/",
    "http://[::a00:1]/",
    "http://[64:ff9b::7f00:1]/",
    "http://[64:ff9b::10.0.0.1]/",
    "http://[64:ff9b::a9fe:a9fe]/",
    "http://[fec0::1]/",
    "http://[feff::1]/",
  ];
  const pub = ["http://100.63.255.255/", "http://100.128.0.1/", "http://192.0.1.1/", "http://198.17.0.1/", "http://198.20.0.1/", "http://223.255.255.255/", "http://[64:ff9b::808:808]/", "http://[2001:db8::1]/", "http://[2606::1]/"];

  it("isPrivateHost covers CGNAT, IPv4-compatible, NAT64, 192.0.0/24, benchmarking, multicast, site-local", () => {
    for (const url of priv) expect(isPrivateHost(new URL(url)), url).toBe(true);
    for (const url of pub) expect(isPrivateHost(new URL(url)), url).toBe(false);
  });

  it('"*" refuses them unless private: true', () => {
    for (const url of priv) {
      expect(checkPolicy({ allow: ["*"] }, url, "host", undefined).ok, url).toBe(false);
      expect(checkPolicy({ allow: ["*"], private: true }, url, "host", undefined).ok, url).toBe(true);
    }
  });
});

describe("N-polish R2 https -> http downgrade", () => {
  it("fails closed on a downgrade redirect even when both are allowlisted", async () => {
    const calls: string[] = [];
    const fake = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith("https:")) return new Response(null, { status: 302, headers: { location: "http://api.example.com/x" } });
      return new Response("plain", { status: 200 });
    }) as typeof fetch;
    const r2 = await rig({ allow: ["api.example.com"] }, { fetch: fake });
    const req = r2.net.fetch("https://api.example.com/start");
    const error = await rejection(req);
    expect(error.code).toBe("blocked");
    expect(error.message).toMatch(/downgrade/);
    expect(req.inspect().detail.blockedBy).toBe("downgrade");
    expect(calls).toEqual(["https://api.example.com/start"]);
    await r2.db.close();
  });

  it("http -> https upgrade is still followed", async () => {
    const fake = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("http:")) return new Response(null, { status: 301, headers: { location: "https://api.example.com/x" } });
      return new Response("secure", { status: 200 });
    }) as typeof fetch;
    const r2 = await rig({ allow: ["api.example.com"] }, { fetch: fake });
    const res = await r2.net.fetch("http://api.example.com/start");
    expect(res.body).toBe("secure");
    await r2.db.close();
  });
});

describe("N-polish request.progress", () => {
  it("body progress is request.progress {bytes, phase}; request.response only at headers and done", async () => {
    const res = await r.net.fetch(`${server.origin}/stream`);
    const total = res.bytes().byteLength;
    const events = r.state.events.tail(500);
    const progress = events.filter((e) => e.type === "request.progress");
    expect(progress.length).toBeGreaterThan(0);
    for (const e of progress) if (e.type === "request.progress") expect(e.data.phase).toBe("body");
    expect(progress.some((e) => e.type === "request.progress" && e.data.bytes > 0)).toBe(true);
    const responses = events.filter((e) => e.type === "request.response");
    expect(responses.length).toBe(2);
    for (const e of responses) if (e.type === "request.response") expect([0, total]).toContain(e.data.bytes);
  });
});
