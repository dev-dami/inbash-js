// agentGuest's host-side parser against a fake KernelDriver: no VM boots in this file.
import { describe, expect, it } from "vitest";
import type { KernelDriver } from "../../src/kernel/driver.ts";
import { agentGuest, FRAME_PREFIX, MAX_FRAME_BYTES } from "../../src/kernel/guest.ts";
import { renderTemplate, script } from "./helpers.ts";

function fakeDriver() {
  const serial = new Set<(chunk: string) => void>();
  const bulk = new Set<(bytes: Uint8Array) => void>();
  const sent: string[] = [];
  const driver: KernelDriver = {
    name: "fake",
    boot: async () => {},
    halt: async () => {},
    run: async () => {},
    destroy: async () => {},
    serialWrite: (data) => void sent.push(data),
    onSerial: (l) => (serial.add(l), () => void serial.delete(l)),
    onBulk: (l) => (bulk.add(l), () => void bulk.delete(l)),
    saveState: async () => new ArrayBuffer(0),
  };
  const enc = new TextEncoder();
  return {
    driver,
    sent,
    line: (frame: string) => serial.forEach((l) => l(`${FRAME_PREFIX}${frame}\n`)),
    bulk: (data: string | Uint8Array) => {
      const b = typeof data === "string" ? enc.encode(data) : data;
      bulk.forEach((l) => l(b));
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
