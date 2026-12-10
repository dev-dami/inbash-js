import { describe, expect, it, vi } from "vitest";
import { argv, sh } from "../../src/core/command.ts";
import { createTestGuest } from "../../src/testing/index.ts";

const text = (chunks: Uint8Array[]): string => Buffer.concat(chunks).toString("utf8");

describe("TestGuest", () => {
  it("answers scripted commands by canonical Command", async () => {
    const guest = createTestGuest();
    guest.script(sh`jq ${".x"}`, { stdout: "1\n", stderr: "warn\n", exitCode: 3 });
    const handle = guest.spawn({ id: "a1", command: JSON.parse(JSON.stringify(sh`jq ${".x"}`)) });
    const out: Uint8Array[] = [];
    const err: Uint8Array[] = [];
    handle.onOutput((stream, bytes) => (stream === "stdout" ? out : err).push(bytes));
    expect(await handle.pid).toBeGreaterThan(0);
    expect(await handle.exit).toEqual({ exitCode: 3, signal: null });
    expect(text(out)).toBe("1\n");
    expect(text(err)).toBe("warn\n");
  });

  it("unscripted commands exit 127 with a clear stderr", async () => {
    const guest = createTestGuest();
    const handle = guest.spawn({ id: "b", command: argv("nope", "x") });
    const err: Uint8Array[] = [];
    handle.onOutput((_s, bytes) => err.push(bytes));
    expect(await handle.exit).toEqual({ exitCode: 127, signal: null });
    expect(text(err)).toContain("no script for: nope x");
  });

  it("hang waits for a signal; STOP holds a timed exit until CONT", async () => {
    vi.useFakeTimers();
    try {
      const guest = createTestGuest();
      guest.script(argv("sleep", "inf"), { hang: true });
      guest.script(argv("sleep", "1"), { durationMs: 1000 });
      const hung = guest.spawn({ id: "h", command: argv("sleep", "inf") });
      const timed = guest.spawn({ id: "t", command: argv("sleep", "1") });
      let timedExit: unknown = null;
      void timed.exit.then((e) => (timedExit = e));
      await guest.signal("t", "STOP");
      await vi.advanceTimersByTimeAsync(5000);
      expect(timedExit).toBeNull();
      await guest.signal("t", "CONT");
      await vi.advanceTimersByTimeAsync(0);
      expect(timedExit).toEqual({ exitCode: 0, signal: null });
      expect(guest.stats().running).toBe(1);
      await guest.signal("h", "TERM");
      expect(await hung.exit).toEqual({ exitCode: null, signal: "TERM" });
      expect(guest.signals()).toEqual([
        { id: "t", signal: "STOP" },
        { id: "t", signal: "CONT" },
        { id: "h", signal: "TERM" },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rpc goes to the onRpc handler; reap kills everything", async () => {
    const guest = createTestGuest();
    expect(await guest.rpc({ from: null, rpc: { call: "store.get", ns: "a", key: "k" } })).toMatchObject({ ok: false });
    guest.onRpc(async (call) => ({ ok: true, value: call.n }));
    expect(await guest.rpc({ from: "p1", rpc: { call: "store.get", ns: "a", key: "k" } })).toEqual({ ok: true, value: 2 });
    guest.script(argv("cat"), { hang: true });
    const h = guest.spawn({ id: "c", command: argv("cat") });
    await guest.reap();
    expect(await h.exit).toEqual({ exitCode: null, signal: "KILL" });
    expect(await guest.handshake("cold")).toEqual({ agentVersion: "test", via: "cold", orphans: [] });
  });
});
