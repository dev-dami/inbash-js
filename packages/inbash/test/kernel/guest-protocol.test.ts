// agentGuest's host-side parser against a fake KernelDriver: no VM boots in this file.
import { describe, expect, it } from "vitest";
import type { KernelDriver } from "../../src/kernel/driver.ts";
import { agentGuest, FRAME_PREFIX, INB2_HEADER_BYTES, MAX_FRAME_BYTES, MAX_RPC_BYTES, RES_CHUNK } from "../../src/kernel/guest.ts";
import { renderTemplate, script } from "./helpers.ts";

function fakeDriver() {
  const serial = new Set<(chunk: string) => void>();
  const bulk = new Map<number, Set<(bytes: Uint8Array) => void>>([
    [0, new Set()],
    [1, new Set()],
  ]);
  const sent: string[] = [];
  const written: { port: number; bytes: Uint8Array }[] = [];
  const driver: KernelDriver = {
    name: "fake",
    boot: async () => {},
    halt: async () => {},
    run: async () => {},
    destroy: async () => {},
    serialWrite: (data) => void sent.push(data),
    onSerial: (l) => (serial.add(l), () => void serial.delete(l)),
    onBulk: (l, port = 0) => (bulk.get(port)!.add(l), () => void bulk.get(port)!.delete(l)),
    bulkWrite: async (port, bytes) => void written.push({ port, bytes: bytes.slice() }),
    saveState: async () => new ArrayBuffer(0),
  };
  const enc = new TextEncoder();
  return {
    driver,
    sent,
    written,
    line: (frame: string) => serial.forEach((l) => l(`${FRAME_PREFIX}${frame}\n`)),
    bulk: (data: string | Uint8Array, port = 0) => {
      const b = typeof data === "string" ? enc.encode(data) : data;
      bulk.get(port)!.forEach((l) => l(b));
    },
  };
}

const header = (id: string, stream: 1 | 2, offset: number, len: number): string => `${FRAME_PREFIX}OUT ${id} ${stream} ${offset} ${len}\n`;

function collect(h: ReturnType<ReturnType<typeof agentGuest>["spawn"]>): () => string {
  let out = "";
  h.onOutput((_s, bytes) => (out += new TextDecoder().decode(bytes)));
  return () => out;
}

describe("agentGuest bulk parser", () => {
  it("rejects a header longer than MAX_FRAME_BYTES and resyncs on the next header", () => {
    const f = fakeDriver();
    const g = agentGuest(f.driver, { render: renderTemplate });
    const out = collect(g.spawn({ id: "a", command: script("x") }));
    f.bulk(header("a", 1, 0, MAX_FRAME_BYTES + 1));
    f.bulk("garbage that is not a frame\n" + "z".repeat(4000) + "\n");
    f.bulk(header("a", 1, 0, 5) + "hello");
    expect(out()).toBe("hello");
    expect(g.stats().noise).toBeGreaterThanOrEqual(2);
  });

  it("a cut frame (payload missing) is dropped on ACK reap; the next RUN's output arrives", async () => {
    const f = fakeDriver();
    const g = agentGuest(f.driver, { render: renderTemplate });
    const a = g.spawn({ id: "a", command: script("yes") });
    collect(a);
    // Header promises 64 KiB, the writer was killed after 10 bytes.
    f.bulk(header("a", 1, 0, 65536) + "y\ny\ny\ny\ny\n");
    const reap = g.reap();
    f.line("ACK reap");
    await reap;
    const b = g.spawn({ id: "b", command: script("echo hi") });
    const out = collect(b);
    f.bulk(header("b", 1, 0, 3) + "hi\n");
    f.line("EXIT b 0");
    expect(await b.exit).toEqual({ exitCode: 0, signal: null });
    expect(out()).toBe("hi\n");
  });

  it("handshake resets a half-parsed frame", async () => {
    const f = fakeDriver();
    const g = agentGuest(f.driver, { render: renderTemplate });
    const out = collect(g.spawn({ id: "a", command: script("x") }));
    f.bulk(header("a", 1, 0, 100) + "partial");
    const hs = g.handshake("restored", 1000);
    const nonce = /PING (\S+)/.exec(f.sent.at(-1) ?? "")?.[1];
    f.line(`PONG ${nonce} a 1`);
    await hs;
    f.bulk(header("a", 1, 7, 4) + "next");
    expect(out()).toBe("partialnext");
  });

  it("drops a malformed header (bad stream, non-numeric len)", () => {
    const f = fakeDriver();
    const g = agentGuest(f.driver, { render: renderTemplate });
    const out = collect(g.spawn({ id: "a", command: script("x") }));
    f.bulk(`${FRAME_PREFIX}OUT a 3 0 2\n${FRAME_PREFIX}OUT a 1 0 -5\n${FRAME_PREFIX}OUT a 1 0 1e3\n`);
    f.bulk(header("a", 2, 0, 2) + "ok");
    expect(out()).toBe("ok");
  });
});

describe("agentGuest ack timeout", () => {
  it("a SIG that is never acknowledged rejects instead of hanging; a late ACK is ignored", async () => {
    const f = fakeDriver();
    const g = agentGuest(f.driver, { render: renderTemplate, ackTimeoutMs: 30 });
    g.spawn({ id: "a", command: script("sleep 9") });
    await expect(g.signal("a", "TERM")).rejects.toThrow(/no ACK/);
    f.line("ACK a");
  });
});

describe("agentGuest REAP", () => {
  it("settles every pending proc as KILL with a reason; pid rejects if it never came", async () => {
    const f = fakeDriver();
    const g = agentGuest(f.driver, { render: renderTemplate });
    const a = g.spawn({ id: "a", command: script("sleep 9") });
    const b = g.spawn({ id: "b", command: script("sleep 9") });
    f.line("PID a 42");
    const reap = g.reap();
    f.line("ACK reap");
    await reap;
    expect(await a.pid).toBe(42);
    expect(await a.exit).toEqual({ exitCode: null, signal: "KILL", reason: "reaped" });
    expect(await b.exit).toEqual({ exitCode: null, signal: "KILL", reason: "reaped" });
    await expect(b.pid).rejects.toThrow(/reaped/);
    expect(g.stats().running).toBe(0);
  });

  it("a real EXIT that arrives before ACK reap keeps its code", async () => {
    const f = fakeDriver();
    const g = agentGuest(f.driver, { render: renderTemplate });
    const a = g.spawn({ id: "a", command: script("exit 3") });
    const reap = g.reap();
    f.line("EXIT a 3");
    f.line("ACK reap");
    await reap;
    expect(await a.exit).toEqual({ exitCode: 3, signal: null });
  });
});

describe("agentGuest RPC (K-RPC: bulk requests, chunked replies)", () => {
  const rpcHeader = (n: number, len: number): string => `${FRAME_PREFIX}RPC ${n} ${len}\n`;
  const enc = new TextEncoder();
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
  /** Decoded reply JSON for RPC n from the frames the host sent (RES or RESC chunks). */
  const replyOf = (sent: readonly string[], n: number): unknown => {
    let b64 = "";
    for (const s of sent) {
      const m = /^(RES|RESC) (\d+) (\S+)(?: ([01]))?\n([^]*)$/.exec(s);
      if (!m || Number(m[2]) !== n) continue;
      if (m[1] === "RES") return JSON.parse(Buffer.from(m[3] as string, "base64").toString("utf8"));
      const part = (m[5] as string).replace(/\n$/, "");
      expect(part.length).toBe(Number(m[3]));
      b64 += part;
      if (m[4] === "1") return JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
    }
    return undefined;
  };

  it("a bulk RPC frame, split across chunks and next to OUT frames, reaches the handler; small reply is one RES line", async () => {
    const f = fakeDriver();
    const g = agentGuest(f.driver, { render: renderTemplate });
    const out = collect(g.spawn({ id: "a", command: script("x") }));
    const calls: unknown[] = [];
    g.onRpc(async (c) => (calls.push(c), { ok: true, value: "v" }));
    const body = enc.encode(JSON.stringify({ call: "store.set", ns: "ns", key: "k", value: "é".repeat(5000), from: "a" }));
    const frame = new Uint8Array([
      ...enc.encode(header("a", 1, 0, 2) + "hi" + rpcHeader(7, body.length)),
      ...body,
      ...enc.encode(header("a", 1, 2, 1) + "!"),
    ]);
    for (let i = 0; i < frame.length; i += 333) f.bulk(frame.subarray(i, i + 333));
    await flush();
    expect(out()).toBe("hi!");
    expect(calls).toEqual([{ n: 7, from: "a", rpc: { call: "store.set", ns: "ns", key: "k", value: "é".repeat(5000) } }]);
    expect(f.sent.at(-1)).toMatch(/^RES 7 \S+\n$/);
    expect(replyOf(f.sent, 7)).toEqual({ ok: true, value: "v" });
  });

  it("two back-to-back bulk RPCs from different processes both arrive intact", async () => {
    const f = fakeDriver();
    const g = agentGuest(f.driver, { render: renderTemplate });
    const got = new Map<number, unknown>();
    g.onRpc(async (c) => (got.set(c.n, c.rpc), { ok: true, value: null }));
    const a = JSON.stringify({ call: "store.set", ns: "n", key: "a", value: "A".repeat(200_000), from: "p1" });
    const b = JSON.stringify({ call: "store.set", ns: "n", key: "b", value: "B".repeat(300_000), from: "p2" });
    f.bulk(rpcHeader(11, a.length) + a + rpcHeader(12, b.length) + b);
    await flush();
    expect(got.get(11)).toMatchObject({ key: "a", value: "A".repeat(200_000) });
    expect(got.get(12)).toMatchObject({ key: "b", value: "B".repeat(300_000) });
  });

  it("rejects an RPC frame over MAX_RPC_BYTES with a too-large reply and resyncs", async () => {
    const f = fakeDriver();
    const g = agentGuest(f.driver, { render: renderTemplate });
    const out = collect(g.spawn({ id: "a", command: script("x") }));
    let called = 0;
    g.onRpc(async () => (called++, { ok: true, value: null }));
    f.bulk(rpcHeader(9, MAX_RPC_BYTES + 1) + "{" + "x".repeat(5000) + "\n");
    f.bulk(header("a", 1, 0, 2) + "ok");
    await flush();
    expect(called).toBe(0);
    expect(out()).toBe("ok");
    expect(replyOf(f.sent, 9)).toMatchObject({ ok: false, code: "too-large" });
  });

  it("a 1 MB reply goes out as RESC chunks, one in flight until its ACK, and reassembles byte-exact", async () => {
    const f = fakeDriver();
    const g = agentGuest(f.driver, { render: renderTemplate });
    const value = Array.from({ length: 1024 * 1024 }, (_, i) => String.fromCharCode(33 + ((i * 7919) % 90))).join("");
    g.onRpc(async () => ({ ok: true, value }));
    f.line("RPC 5 " + Buffer.from(JSON.stringify({ call: "store.get", ns: "n", key: "k", from: null })).toString("base64"));
    let acks = 0;
    for (;;) {
      await flush();
      const last = f.sent.at(-1) ?? "";
      expect(last).toMatch(/^RESC 5 \d+ [01]\n/);
      expect(last.length).toBeLessThanOrEqual(RES_CHUNK + 32);
      // Nothing more is sent until the guest ACKs this chunk.
      const before = f.sent.length;
      await flush();
      expect(f.sent.length).toBe(before);
      if (/^RESC 5 \d+ 1\n/.test(last)) break;
      f.line("ACK r5");
      acks++;
    }
    f.line("ACK r5");
    expect(acks).toBeGreaterThan(30);
    expect(replyOf(f.sent, 5)).toEqual({ ok: true, value });
  });

  it("a reply over MAX_RPC_BYTES becomes a too-large error", async () => {
    const f = fakeDriver();
    const g = agentGuest(f.driver, { render: renderTemplate });
    g.onRpc(async () => ({ ok: true, value: "x".repeat(MAX_RPC_BYTES) }));
    f.line("RPC 6 " + Buffer.from(JSON.stringify({ call: "store.get", ns: "n", key: "k" })).toString("base64"));
    await flush();
    expect(replyOf(f.sent, 6)).toMatchObject({ ok: false, code: "too-large" });
  });
});

describe("agentGuest INB2 (protocol v2: RPC frames on port 1)", () => {
  const enc = new TextEncoder();
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
  const rpcq = (tag: number, proc: string, argv: readonly string[], body: string | Uint8Array = ""): Uint8Array => {
    const fields = enc.encode([proc, String(argv.length), ...argv].map((f) => `${f}\0`).join(""));
    const b = typeof body === "string" ? enc.encode(body) : body;
    const head = enc.encode(`INB2 RPCQ ${String(tag).padStart(10)} ${String(fields.length + b.length).padStart(10)}\n`);
    expect(head.length).toBe(INB2_HEADER_BYTES);
    const out = new Uint8Array(head.length + fields.length + b.length);
    out.set(head);
    out.set(fields, head.length);
    out.set(b, head.length + fields.length);
    return out;
  };
  /** Every RPCR frame the host wrote on port 1: tag, exit code, text. */
  const replies = (written: readonly { port: number; bytes: Uint8Array }[]) =>
    written.map(({ port, bytes }) => {
      expect(port).toBe(1);
      const head = Buffer.from(bytes.subarray(0, INB2_HEADER_BYTES)).toString("latin1");
      const m = /^INB2 RPCR +(\d+) +(\d+)\n$/.exec(head);
      expect(m).not.toBeNull();
      const payload = Buffer.from(bytes.subarray(INB2_HEADER_BYTES)).toString("utf8");
      expect(bytes.length - INB2_HEADER_BYTES).toBe(Number(m![2]));
      const nl = payload.indexOf("\n");
      return { tag: Number(m![1]), exit: Number(payload.slice(0, nl)), text: payload.slice(nl + 1) };
    });

  it("store get, split into 7-byte chunks, reaches the handler with from; the value reply is raw + newline, exit 0", async () => {
    const f = fakeDriver();
    const g = agentGuest(f.driver);
    const calls: unknown[] = [];
    g.onRpc(async (c) => (calls.push(c), { ok: true, value: "hello" }));
    const frame = rpcq(42, "p1", ["store", "get", "ns", "k"]);
    for (let i = 0; i < frame.length; i += 7) f.bulk(frame.subarray(i, i + 7), 1);
    await flush();
    expect(calls).toEqual([{ n: 42, from: "p1", rpc: { call: "store.get", ns: "ns", key: "k" } }]);
    expect(replies(f.written)).toEqual([{ tag: 42, exit: 0, text: "hello\n" }]);
  });

  it("store set: the body is JSON when it parses, else a string without trailing newlines; --ttl; empty proc -> from null", async () => {
    const f = fakeDriver();
    const g = agentGuest(f.driver);
    const calls: { rpc: unknown; from: string | null }[] = [];
    g.onRpc(async (c) => (calls.push({ rpc: c.rpc, from: c.from }), { ok: true, value: null }));
    f.bulk(rpcq(1, "", ["store", "set", "ns", "a"], '{"x": [1, 2]}\n'), 1);
    f.bulk(rpcq(2, "p", ["store", "set", "ns", "b", "--ttl", "60"], "plain text\n\n"), 1);
    await flush();
    expect(calls).toEqual([
      { from: null, rpc: { call: "store.set", ns: "ns", key: "a", value: { x: [1, 2] } } },
      { from: "p", rpc: { call: "store.set", ns: "ns", key: "b", value: "plain text", ttl: 60 } },
    ]);
    expect(replies(f.written)).toEqual([
      { tag: 1, exit: 0, text: "" },
      { tag: 2, exit: 0, text: "" },
    ]);
  });

  it("fetch maps -X/-H/-d like the v1 CLI; the reply prints body raw; list prints compact JSON", async () => {
    const f = fakeDriver();
    const g = agentGuest(f.driver);
    const calls: unknown[] = [];
    g.onRpc(async (c) => (calls.push(c.rpc), c.rpc.call === "net.fetch" ? { ok: true, value: { status: 200, body: "B" } } : { ok: true, value: ["a", "b"] }));
    f.bulk(rpcq(3, "p", ["fetch", "-X", "POST", "-H", "A: b:c", "-H", "X:y", "-d", "q=1", "http://h/"]), 1);
    f.bulk(rpcq(4, "p", ["store", "list", "ns", "pre"]), 1);
    await flush();
    expect(calls).toEqual([
      { call: "net.fetch", url: "http://h/", method: "POST", headers: [["A", "b:c"], ["X", "y"]], body: "q=1" },
      { call: "store.list", ns: "ns", prefix: "pre" },
    ]);
    expect(replies(f.written)).toEqual([
      { tag: 3, exit: 0, text: "B" },
      { tag: 4, exit: 0, text: '["a","b"]\n' },
    ]);
  });

  it("usage errors exit 2 without calling the handler; op errors exit 1 with 'inbash: code: message'", async () => {
    const f = fakeDriver();
    const g = agentGuest(f.driver);
    let n = 0;
    g.onRpc(async () => (n++, { ok: false, code: "denied", message: "nope" }));
    f.bulk(rpcq(5, "p", ["store", "get", "ns"]), 1);
    f.bulk(rpcq(6, "p", ["store", "delete", "ns", "k"]), 1);
    await flush();
    const [usage, denied] = replies(f.written);
    expect(usage).toMatchObject({ tag: 5, exit: 2 });
    expect(usage!.text).toMatch(/^usage: inbash store get/);
    expect(denied).toEqual({ tag: 6, exit: 1, text: "inbash: denied: nope\n" });
    expect(n).toBe(1);
  });

  it("garbage before a header is dropped up to the next 'I' (resync); two frames in one chunk both answered", async () => {
    const f = fakeDriver();
    const g = agentGuest(f.driver);
    g.onRpc(async (c) => ({ ok: true, value: (c.rpc as { key: string }).key }));
    const junk = enc.encode("xxIIINB2 junk that is not a header at all....");
    const a = rpcq(7, "p", ["store", "get", "ns", "a"]);
    const b = rpcq(8, "p", ["store", "get", "ns", "b"]);
    f.bulk(new Uint8Array([...junk, ...a, ...b]), 1);
    await flush();
    expect(replies(f.written)).toEqual([
      { tag: 7, exit: 0, text: "a\n" },
      { tag: 8, exit: 0, text: "b\n" },
    ]);
    expect(g.stats().noise).toBeGreaterThan(0);
  });

  it("a header over MAX_RPC_BYTES gets a too-large reply; its payload is skipped and the next frame is answered", async () => {
    const f = fakeDriver();
    const g = agentGuest(f.driver);
    let n = 0;
    g.onRpc(async () => (n++, { ok: true, value: "ok" }));
    const len = MAX_RPC_BYTES + 1;
    f.bulk(enc.encode(`INB2 RPCQ ${"9".padStart(10)} ${String(len).padStart(10)}\n`), 1);
    const chunk = new Uint8Array(1024 * 1024).fill(0x49); // 'I' bytes: a resync scanner would choke on them
    for (let left = len; left > 0; left -= chunk.length) f.bulk(chunk.subarray(0, Math.min(chunk.length, left)), 1);
    f.bulk(rpcq(10, "p", ["store", "get", "ns", "k"]), 1);
    await flush();
    const [big, next] = replies(f.written);
    expect(big).toEqual({ tag: 9, exit: 1, text: `inbash: too-large: request of ${len} bytes exceeds ${MAX_RPC_BYTES}\n` });
    expect(next).toEqual({ tag: 10, exit: 0, text: "ok\n" });
    expect(n).toBe(1);
  });

  it("ACK reap drops a half-parsed port-1 frame", async () => {
    const f = fakeDriver();
    const g = agentGuest(f.driver);
    g.onRpc(async () => ({ ok: true, value: "ok" }));
    const cut = rpcq(11, "p", ["store", "get", "ns", "k"]);
    f.bulk(cut.subarray(0, 40), 1);
    const reaped = g.reap();
    f.line("ACK reap");
    await reaped;
    f.bulk(rpcq(12, "p", ["store", "get", "ns", "k"]), 1);
    await flush();
    expect(replies(f.written)).toEqual([{ tag: 12, exit: 0, text: "ok\n" }]);
  });

  it("a 1 MiB value reply is one RPCR frame, byte-exact", async () => {
    const f = fakeDriver();
    const g = agentGuest(f.driver);
    const value = "é".repeat(512 * 1024);
    g.onRpc(async () => ({ ok: true, value }));
    f.bulk(rpcq(13, "p", ["store", "get", "ns", "k"]), 1);
    await flush();
    expect(f.written).toHaveLength(1);
    expect(replies(f.written)).toEqual([{ tag: 13, exit: 0, text: `${value}\n` }]);
  });
});
