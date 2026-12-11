/** `@dev-dami/inbash/server` createRunsHandler: the reference receiver for cron.report. */
import { describe, expect, it } from "vitest";
import { createMemoryRunsStore, createRunsHandler, parseRun } from "../../src/server/index.ts";
import type { ReportedRun } from "../../src/server/index.ts";

const URL_ = "https://api.example.test/runs";

function run(key: string, over: Partial<ReportedRun> = {}): ReportedRun {
  return {
    key,
    kind: "run",
    job_id: "a",
    scheduled_for: 60_000,
    last_scheduled_for: null,
    attempt: 0,
    status: "succeeded",
    exit_code: 0,
    started_at: 60_010,
    ended_at: 60_110,
    duration_ms: 100,
    count: 1,
    created_at: 60_120,
    ...over,
  };
}

function setup(options: { burst?: number; refillMs?: number; maxBodyBytes?: number; maxRows?: number } = {}) {
  let clock = 1_000_000;
  const store = createMemoryRunsStore();
  const handler = createRunsHandler({
    authenticate: (r) => r.headers.get("authorization")?.replace(/^Bearer /, "") ?? null,
    store,
    now: () => clock,
    ...options,
  });
  const post = (body: unknown, user: string | null = "u1", init: RequestInit = {}): Promise<Response> =>
    handler(
      new Request(URL_, {
        method: "POST",
        headers: { "content-type": "application/json", ...(user === null ? {} : { authorization: `Bearer ${user}` }) },
        body: typeof body === "string" ? body : JSON.stringify(body),
        ...init,
      }),
    );
  return { store, handler, post, tick: (ms: number) => (clock += ms), now: () => clock };
}

describe("@dev-dami/inbash/server createRunsHandler", () => {
  it("acks stored keys, keeps client fields and stamps user + server receive time", async () => {
    const s = setup();
    const res = await s.post({ runs: [run("a|1|0"), run("a|2|0", { status: "failed", exit_code: 1 })] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ acked: ["a|1|0", "a|2|0"] });
    expect(s.store.runs()).toMatchObject([
      { key: "a|1|0", user: "u1", received_at: s.now(), created_at: 60_120 },
      { key: "a|2|0", status: "failed", exit_code: 1 },
    ]);
  });

  it("dedupes on (user, key): a resend is acked and stored once; another user's same key is separate", async () => {
    const s = setup();
    await s.post({ runs: [run("a|1|0")] });
    const again = await s.post({ runs: [run("a|1|0", { exit_code: 9 })] });
    expect(await again.json()).toEqual({ acked: ["a|1|0"] });
    await s.post({ runs: [run("a|1|0")] }, "u2");
    expect(s.store.runs().map((r) => [r.user, r.key, r.exit_code])).toEqual([
      ["u1", "a|1|0", 0],
      ["u2", "a|1|0", 0],
    ]);
  });

  it("401 without a user, 405 for anything but POST, 400 for a non-JSON or shapeless body", async () => {
    const s = setup();
    expect((await s.post({ runs: [] }, null)).status).toBe(401);
    expect((await s.handler(new Request(URL_))).status).toBe(405);
    expect((await s.post("{nope")).status).toBe(400);
    expect((await s.post({ rows: [] })).status).toBe(400);
    expect(s.store.runs()).toHaveLength(0);
  });

  it("413 past the body cap (streamed, no content-length needed) or the row cap", async () => {
    const s = setup({ maxBodyBytes: 1_000, maxRows: 3 });
    const big = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 10; i++) c.enqueue(new Uint8Array(500).fill(32));
        c.close();
      },
    });
    const streamed = await s.handler(
      new Request(URL_, { method: "POST", headers: { authorization: "Bearer u1" }, body: big, duplex: "half" } as RequestInit & { duplex: "half" }),
    );
    expect(streamed.status).toBe(413);
    expect((await s.post({ runs: [run("1"), run("2"), run("3"), run("4")] })).status).toBe(413);
    expect(s.store.runs()).toHaveLength(0);
  });

  it("malformed rows are acked as rejected (never resent forever) and not stored", async () => {
    const s = setup();
    const res = await s.post({ runs: [run("ok"), { ...run("bad"), status: "running" }, { ...run("worse"), scheduled_for: "x" }, 42] });
    expect(await res.json()).toEqual({ acked: ["ok", "bad", "worse"], rejected: ["bad", "worse"] });
    expect(s.store.runs().map((r) => r.key)).toEqual(["ok"]);
    expect(parseRun(run("k", { kind: "summary", count: 5, last_scheduled_for: 120_000 }))).not.toBeNull();
    expect(parseRun(run("k", { count: 0 }))).toBeNull();
  });

  it("per-user token bucket: 429 with Retry-After once the burst is spent; refills over time; users are independent", async () => {
    const s = setup({ burst: 2, refillMs: 10_000 });
    expect((await s.post({ runs: [run("1")] })).status).toBe(200);
    expect((await s.post({ runs: [run("2")] })).status).toBe(200);
    const limited = await s.post({ runs: [run("3")] });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("10");
    expect(await limited.json()).toMatchObject({ retryAfter: 10 });
    expect((await s.post({ runs: [run("3")] }, "u2")).status).toBe(200);
    s.tick(10_000);
    expect((await s.post({ runs: [run("3")] })).status).toBe(200);
    expect(s.store.runs().filter((r) => r.user === "u1")).toHaveLength(3);
  });

  it("a store.put rejection is a 503 with Retry-After, not an escaped error", async () => {
    const handler = createRunsHandler({
      authenticate: () => "u1",
      store: { put: () => Promise.reject(new Error("db down")) },
    });
    const res = await handler(new Request(URL_, { method: "POST", body: JSON.stringify({ runs: [run("1")] }) }));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("30");
  });
});
