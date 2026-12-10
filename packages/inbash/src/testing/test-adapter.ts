/**
 * testAdapter(caps): TEST DOUBLE. A `TestGuest` behind the `KernelAdapter` interface with
 * configurable capabilities, so tests can check that the runtime degrades correctly for
 * any caps combination. It runs nothing; real behaviour is checked against v86.
 *
 * Verbs outside `caps` reject ControllerError("unsupported") through the same
 * `gateGuest`/`checkBoot` rules every adapter uses. Snapshots are a tagged marker
 * buffer: `restore` accepts only what `save` produced.
 */
import { checkBoot, FULL_CAPS, gateGuest, unsupported } from "../kernel/adapter.ts";
import type { AdapterBootOptions, BulkChannel, Capabilities, GuestSession, KernelAdapter } from "../kernel/adapter.ts";
import { KernelError } from "../kernel/errors.ts";
import type { ResolvedImage } from "../rootfs/image.ts";
import { createTestGuest, type TestGuest, type TestGuestOptions } from "./index.ts";

export { FULL_CAPS };

export interface TestAdapter extends KernelAdapter {
  /** The scripted guest underneath (ungated). Script responses before or after boot. */
  readonly testGuest: TestGuest;
  readonly script: TestGuest["script"];
  /** How often each adapter verb was called. */
  readonly calls: () => Readonly<Record<"boot" | "restore" | "save" | "halt" | "run" | "destroy", number>>;
  readonly halted: () => boolean;
  /** Bytes the host wrote to the bulk channel. */
  readonly bulkReceived: () => number;
  /** Simulate the machine dying on its own: fires onDown once. */
  readonly crash: (error: Error) => void;
}

const MAGIC = "inbash-test-adapter-snapshot:1";
const none = { path: "none", sha256: "", bytes: 0 };

/** A placeholder image: testAdapter never loads it. */
export const TEST_IMAGE: ResolvedImage = {
  manifest: {
    schema: 1,
    id: "test-adapter",
    arch: "i386",
    kernel: none,
    initrd: none,
    bios: { seabios: none, vgabios: none, v86Commit: "none" },
    cmdline: "",
    agentVersion: "test",
    packages: [],
    minMemoryBytes: 0,
  },
  load: () => Promise.reject(new Error("testAdapter: TEST_IMAGE has no artifacts")),
};

/** Boot options for testAdapter (image and memory are ignored). */
export const TEST_BOOT: AdapterBootOptions = { image: TEST_IMAGE, memoryBytes: 128 * 1024 * 1024, network: { mode: "gateway" } };

/** Options for the scripted guest underneath (e.g. `pidDelayMs`). */
export type TestAdapterOptions = TestGuestOptions;

/** Create the test adapter. `caps` overrides FULL_CAPS field by field. */
export function testAdapter(caps: Partial<Capabilities> = {}, options: TestAdapterOptions = {}): TestAdapter {
  const resolved: Capabilities = { ...FULL_CAPS, ...caps };
  const testGuest = createTestGuest(options);
  const counts = { boot: 0, restore: 0, save: 0, halt: 0, run: 0, destroy: 0 };
  const downListeners = new Set<(error: Error) => void>();
  let booted = false;
  let destroyed = false;
  let halted = false;
  let down: Error | null = null;
  let bulkBytes = 0;
  const bulkListeners = new Set<(bytes: Uint8Array) => void>();

  const bulk: BulkChannel = {
    async write(bytes) {
      bulkBytes += bytes.byteLength;
    },
    onData(listener) {
      bulkListeners.add(listener);
      return () => {
        bulkListeners.delete(listener);
      };
    },
  };

  const alive = (): void => {
    if (down) throw down;
    if (destroyed) throw new KernelError("destroyed", "testAdapter: destroyed");
    if (!booted) throw new Error("testAdapter: no machine (call boot or restore first)");
  };

  const start = async (options: AdapterBootOptions, via: "cold" | "restored"): Promise<GuestSession> => {
    checkBoot(resolved, options);
    if (destroyed) throw new KernelError("destroyed", "testAdapter: destroyed");
    if (booted) throw new Error("testAdapter: this adapter already owns a machine; create a new adapter");
    booted = true;
    const handshake = await testGuest.handshake(via);
    return { guest: gateGuest(testGuest, resolved), handshake, ...(resolved.bulk ? { bulk } : {}) };
  };

  return {
    name: "test-adapter",
    caps: resolved,
    testGuest,
    script: testGuest.script,
    async boot(options) {
      counts.boot++;
      return start(options, "cold");
    },
    async restore({ state, ...options }) {
      counts.restore++;
      if (!resolved.snapshots) throw unsupported("machine:main", "testAdapter: snapshots are off (caps.snapshots false)");
      if (new TextDecoder().decode(state) !== MAGIC) throw new KernelError("state-mismatch", "testAdapter: not a testAdapter snapshot");
      return start(options, "restored");
    },
    async save() {
      counts.save++;
      if (!resolved.snapshots) throw unsupported("machine:main", "testAdapter: snapshots are off (caps.snapshots false)");
      alive();
      return new TextEncoder().encode(MAGIC).buffer as ArrayBuffer;
    },
    async halt() {
      counts.halt++;
      alive();
      halted = true;
    },
    async run() {
      counts.run++;
      alive();
      halted = false;
    },
    async destroy() {
      counts.destroy++;
      if (destroyed) return;
      destroyed = true;
      await testGuest.reap();
    },
    onDown(listener) {
      downListeners.add(listener);
      return () => {
        downListeners.delete(listener);
      };
    },
    calls: () => ({ ...counts }),
    halted: () => halted,
    bulkReceived: () => bulkBytes,
    crash(error) {
      if (down) return;
      down = error;
      for (const listener of [...downListeners]) listener(error);
    },
  };
}
