import { describe, expect, it } from "vitest";
import { createFsRuntime } from "../../src/runtime/assemble/fs.ts";
import { createGuestGate } from "../../src/runtime/machine/gate.ts";
import type { Guest, GuestFs } from "../../src/kernel/guest.ts";

const fakeFs = (calls: string[]): GuestFs => ({
  call: async (verb, args) => (calls.push(`${verb} ${args.join(" ")}`), { exit: 0, body: new TextEncoder().encode("") }),
  write: async (_p, _m, _k, chunks) => {
    for await (const _ of chunks);
    return { exit: 0, body: new Uint8Array(0) };
  },
  watch: () => ({ ready: Promise.resolve({ exit: 0, body: new Uint8Array(0) }), stop: () => {} }),
});
const state = () => {
  const events: unknown[] = [];
  return { events, state: { commit: (_s: unknown, _n: unknown, e: unknown[]) => void events.push(...e) } as never };
};

describe("assemble/fs: queue before ready", () => {
  it("fs calls wait for open(), then run; kill() rejects later calls", async () => {
    const calls: string[] = [];
    const s = state();
    const { gate, fs } = createFsRuntime({ gate: createGuestGate(), state: s.state, source: "machine:main" });
    const early = fs.stat("/tmp/x");
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toEqual([]);
    gate.attach({ fs: fakeFs(calls), onRpc: () => () => {} } as unknown as Guest);
    gate.open();
    expect(await early).toBeNull();
    expect(calls).toEqual(["stat /tmp/x"]);
    await fs.writeFile("/tmp/y", "abc");
    expect(s.events).toEqual([{ type: "fs.write", data: { path: "/tmp/y", size: 3, sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" } }]);
    gate.kill();
    await expect(fs.stat("/tmp/x")).rejects.toMatchObject({ code: "machine-down" });
  });

  it("a kernel without guest fs rejects unsupported", async () => {
    const { gate, fs } = createFsRuntime({ gate: createGuestGate(), state: state().state, source: "machine:main" });
    gate.attach({ onRpc: () => () => {} } as unknown as Guest);
    gate.open();
    await expect(fs.stat("/tmp")).rejects.toMatchObject({ code: "unsupported" });
  });
});
