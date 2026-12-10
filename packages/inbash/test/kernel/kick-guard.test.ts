// bulkWrite's wait for guest buffers on a fake v86 (no boot): with the notify hook
// installed but never firing, a wait ends on the KICK_GUARD_MS (50 ms) timer; with the
// hook off it is one macrotask; a notify ends it at once.
import { describe, expect, it } from "vitest";
import { createV86Driver, type BulkStats } from "../../src/kernel/v86-driver.ts";
import type { ResolvedImage } from "../../src/rootfs/image.ts";

const art = (path: string) => ({ path, sha256: "", bytes: 1 });
const image: ResolvedImage = {
  manifest: {
    schema: 1,
    id: "fake",
    arch: "i386",
    kernel: art("k"),
    initrd: art("i"),
    bios: { seabios: art("s"), vgabios: art("v"), v86Commit: "" },
    cmdline: "",
    agentVersion: "2",
    packages: [],
    minMemoryBytes: 80 * 1024 * 1024,
  } as ResolvedImage["manifest"],
  load: async () => new ArrayBuffer(1),
};

/** One fake emulator: port 1's receive queue (queues[4]) has buffers while `avail`. */
function fake() {
  const st = { avail: false, sent: 0, notify: null as null | (() => void) };
  const entry = { write16: (_v: number): void => {} };
  class FakeV86 {
    v86 = {
      cpu: {
        devices: {
          virtio_console: {
            SendEvent: (): void => {},
            virtio: { queues: [0, 1, 2, 3, 4].map(() => ({ has_request: () => st.avail })), pci_bars: [undefined, { entries: [entry] }] },
          },
        },
      },
    };
    bus = { send: (_n: string, b: Uint8Array): void => void (st.sent += b.length) };
    add_listener(ev: string, fn: () => void): void {
      if (ev === "emulator-ready") setImmediate(fn);
    }
    async destroy(): Promise<void> {}
  }
  st.notify = () => entry.write16(0);
  return { st, loadV86: async () => ({ V86: FakeV86 }) as never };
}

async function waitOnce(kickHook: boolean | undefined, release: (st: ReturnType<typeof fake>["st"]) => void) {
  const f = fake();
  const d = createV86Driver({ wasmUrl: "x", loadV86: f.loadV86, ...(kickHook === undefined ? {} : { kickHook }) });
  await d.boot({ image, memoryBytes: 128 * 1024 * 1024, network: { mode: "gateway" } } as Parameters<typeof d.boot>[0]);
  const t0 = performance.now();
  const p = d.bulkWrite(1, new Uint8Array(5000));
  // The pump starts on a microtask; by the next macrotask it waits for buffers.
  await new Promise<void>((r) => setImmediate(r));
  release(f.st);
  await p;
  const ms = performance.now() - t0;
  const s: BulkStats = d.bulkStats();
  await d.destroy();
  return { ms, s, sent: f.st.sent };
}

describe("bulkWrite wait", () => {
  it("hook installed, never fires: the wait ends on the 50 ms guard", async () => {
    const r = await waitOnce(undefined, (st) => (st.avail = true));
    expect(r.s).toMatchObject({ hooked: true, kicks: 0, waits: 1 });
    expect(r.sent).toBe(5000);
    expect(r.ms).toBeGreaterThanOrEqual(45);
    expect(r.ms).toBeLessThan(1000);
  });

  it("a notify ends the wait before the guard", async () => {
    const r = await waitOnce(undefined, (st) => {
      st.avail = true;
      st.notify?.();
    });
    expect(r.s).toMatchObject({ hooked: true, kicks: 1, waits: 1 });
    expect(r.ms).toBeLessThan(45);
  });

  it("kickHook: false polls once per macrotask (no guard timer)", async () => {
    const r = await waitOnce(false, (st) => (st.avail = true));
    expect(r.s).toMatchObject({ hooked: false, kicks: 0, waits: 1 });
    expect(r.sent).toBe(5000);
    expect(r.ms).toBeLessThan(45);
  });
});
