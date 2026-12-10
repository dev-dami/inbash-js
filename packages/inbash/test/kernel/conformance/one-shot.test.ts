// oneShotGuest (a Guest for kernels without processes) and runConformance's required `skip`.
import { describe, expect, it, vi } from "vitest";
import { argv } from "../../../src/core/command.ts";
import { ControllerError } from "../../../src/core/controller.ts";
import { oneShotGuest } from "../../../src/kernel/adapter.ts";
import { runConformance, testAdapter, TEST_BOOT, type ConformanceTestApi } from "../../../src/testing/index.ts";

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const isUnsupported = (e: unknown): boolean => e instanceof ControllerError && e.code === "unsupported";

describe("oneShotGuest", () => {
  it("synthesises PID 1, output with running offsets and EXIT", async () => {
    const guest = oneShotGuest(async (_command, io) => {
      io.write("stdout", new TextEncoder().encode("ab"));
      io.write("stdout", new TextEncoder().encode("cd"));
      io.write("stderr", new TextEncoder().encode("e"));
      return 3;
    }, { name: "wasi-test" });
    expect(await guest.handshake("cold", 1000)).toEqual({ agentVersion: "wasi-test", via: "cold", orphans: [] });
    const handle = guest.spawn({ id: "a", command: argv("prog") });
    const seen: [string, string, number][] = [];
    handle.onOutput((stream, bytes, offset) => seen.push([stream, text(bytes), offset]));
    expect(await handle.pid).toBe(1);
    expect(await handle.exit).toEqual({ exitCode: 3, signal: null });
    expect(seen).toEqual([
      ["stdout", "ab", 0],
      ["stdout", "cd", 2],
      ["stderr", "e", 0],
    ]);
    expect(guest.stats().running).toBe(0);
  });

  it("runs one process at a time; a thrown run exits 1 with the message on stderr", async () => {
    let release!: () => void;
    const guest = oneShotGuest(async (command) => {
      if (command.kind === "argv" && command.argv[0] === "boom") throw new Error("engine trap");
      await new Promise<void>((r) => (release = r));
      return 0;
    }, { name: "x" });
    const first = guest.spawn({ id: "a", command: argv("wait") });
    expect(() => guest.spawn({ id: "b", command: argv("wait") })).toThrow(ControllerError);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    release();
    expect(await first.exit).toEqual({ exitCode: 0, signal: null });
    const boom = guest.spawn({ id: "c", command: argv("boom") });
    let err = "";
    boom.onOutput((_s, bytes) => (err += text(bytes)));
    expect(await boom.exit).toEqual({ exitCode: 1, signal: null });
    expect(err).toBe("engine trap\n");
  });

  it("TERM/KILL abort the run; STOP/CONT reject unsupported; REAP kills; put rejects without a filesystem", async () => {
    let aborted: AbortSignal | null = null;
    const guest = oneShotGuest(
      (_command, io) =>
        new Promise<number>((_resolve, reject) => {
          aborted = io.abort;
          io.abort.addEventListener("abort", () => reject(io.abort.reason));
        }),
      { name: "x" },
    );
    const a = guest.spawn({ id: "a", command: argv("hang") });
    await vi.waitFor(() => expect(aborted).not.toBeNull());
    expect(isUnsupported(await guest.signal("a", "STOP").catch((e: unknown) => e))).toBe(true);
    expect(isUnsupported(await guest.signal("a", "CONT").catch((e: unknown) => e))).toBe(true);
    await guest.signal("a", "TERM");
    expect(await a.exit).toEqual({ exitCode: null, signal: "TERM" });
    expect(aborted!.aborted).toBe(true);

    const b = guest.spawn({ id: "b", command: argv("hang") });
    await guest.reap();
    expect(await b.exit).toEqual({ exitCode: null, signal: "KILL" });
    expect(isUnsupported(await guest.put("/x", new Uint8Array(1)).catch((e: unknown) => e))).toBe(true);
  });
});

describe("runConformance: skip is required", () => {
  const noop = (): void => {};
  const api = {
    describe: (_n: string, body: () => void) => body(),
    it: noop,
    beforeAll: noop,
    afterAll: noop,
  };

  it("throws a TypeError without test.skip", () => {
    expect(() => runConformance(() => testAdapter(), { boot: () => TEST_BOOT, test: api as unknown as ConformanceTestApi })).toThrow(/skip is required/);
  });

  it("registers an undeclared capability group through skip", () => {
    const skipped: string[] = [];
    runConformance(() => testAdapter({ signals: false }), {
      boot: () => TEST_BOOT,
      test: { ...api, skip: (name: string) => void skipped.push(name) },
    });
    expect(skipped.some((name) => /skipped/.test(name))).toBe(true);
  });
});
