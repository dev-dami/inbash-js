// A v86 worker that dies after boot: the driver goes dead, the machine fails machine-down, live processes settle.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { isTerminal } from "../../src/core/controller.ts";
import type { KernelDriver } from "../../src/kernel/driver.ts";
import { createWorkerDriver, type FromWorker, type ToWorker } from "../../src/kernel/worker-driver.ts";
import type { ImageManifest, ResolvedImage } from "../../src/rootfs/image.ts";
import { create } from "../../src/runtime/boot.ts";

const artifact = (path: string) => ({ path, bytes: 4, sha256: "0" });
const manifest = {
  schema: 1,
  id: "fake",
  arch: "i386",
  kernel: artifact("vmlinuz"),
  initrd: artifact("initrd.gz"),
  bios: { seabios: artifact("seabios.bin"), vgabios: artifact("vgabios.bin"), v86Commit: "0" },
  cmdline: "",
  agentVersion: "1",
  packages: [],
  minMemoryBytes: 0,
} as unknown as ImageManifest;
const image: ResolvedImage = { manifest, load: async () => new ArrayBuffer(4) };

type Listener = (event: { message?: string; data?: unknown; preventDefault: () => void }) => void;

/** Answers every request at once; `crash()` fires the `error` event a dying worker would. */
class FakeWorker {
  static last: FakeWorker | null = null;
  readonly listeners = new Map<string, Listener[]>();
  readonly posted: ToWorker[] = [];
  terminated = false;
  /** Methods left unanswered (to observe a pending call failing). */
  readonly silent = new Set<string>();
  constructor() {
    FakeWorker.last = this;
  }
  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  postMessage(msg: ToWorker): void {
    this.posted.push(msg);
    if (msg.t === "serial") return;
    if (msg.t === "call" && this.silent.has(msg.method)) return;
    const reply: FromWorker = { t: "reply", id: msg.id, ok: true };
    queueMicrotask(() => this.emit("message", { data: reply, preventDefault: () => {} }));
  }
  terminate(): void {
    this.terminated = true;
  }
  emit(type: string, event: Parameters<Listener>[0]): void {
    for (const l of this.listeners.get(type) ?? []) l(event);
  }
  crash(message = "out of memory"): void {
    this.emit("error", { message, preventDefault: () => {} });
  }
}

beforeAll(() => {
  vi.stubGlobal("Worker", FakeWorker);
});
afterAll(() => {
  vi.unstubAllGlobals();
});
afterEach(() => {
  FakeWorker.last = null;
});

describe("worker driver: crash after boot", () => {
  it("goes dead: pending and later calls reject with the cause, serialWrite throws, onDown fires once", async () => {
    const driver = createWorkerDriver({ wasmUrl: "http://test/v86.wasm" });
    const down: Error[] = [];
    driver.onDown!((e) => down.push(e));
    await driver.boot({ image, memoryBytes: 256 * 1024 * 1024, network: { mode: "gateway" } });
    const w = FakeWorker.last!;
    w.silent.add("halt");
    const pending = driver.halt();
    w.crash();
    await expect(pending).rejects.toThrow(/v86 worker failed: out of memory/);
    expect(down.map((e) => e.message)).toEqual(["v86 worker failed: out of memory"]);
    expect(w.terminated).toBe(true);
    await expect(driver.run()).rejects.toBe(down[0]);
    await expect(driver.saveState()).rejects.toBe(down[0]);
    expect(() => driver.serialWrite("x")).toThrow(down[0]!);
    w.crash("again");
    expect(down).toHaveLength(1);
    await driver.destroy();
  });

  it("a crash during boot rejects boot and does not fire onDown", async () => {
    const driver = createWorkerDriver({ wasmUrl: "http://test/v86.wasm" });
    const down: Error[] = [];
    driver.onDown!((e) => down.push(e));
    const orig = FakeWorker.prototype.postMessage;
    FakeWorker.prototype.postMessage = function (this: FakeWorker, msg: ToWorker) {
      this.posted.push(msg);
      queueMicrotask(() => this.crash("could not load v86.worker.js"));
    };
    try {
      await expect(driver.boot({ image, memoryBytes: 256 * 1024 * 1024, network: { mode: "gateway" } })).rejects.toThrow(/could not load/);
    } finally {
      FakeWorker.prototype.postMessage = orig;
    }
    expect(down).toEqual([]);
  });
});

describe("runtime: the machine fails machine-down when its driver dies", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "inbash-crash-"));
    await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("settles live processes and fails the machine", async () => {
    let die!: (error: Error) => void;
    const serial = new Set<(chunk: string) => void>();
    const driver: KernelDriver = {
      name: "fake",
      boot: async () => {
        queueMicrotask(() => {
          for (const l of serial) l("\x1eINB1 READY 1\n");
        });
      },
      halt: async () => {},
      run: async () => {},
      destroy: async () => {},
      serialWrite: () => {},
      onSerial: (l) => (serial.add(l), () => serial.delete(l)),
      onBulk: () => () => {},
      bulkWrite: async () => {},
      saveState: async () => new ArrayBuffer(0),
      onDown: (l) => {
        die = l;
        return () => {};
      },
    };
    const rt = create({ kernel: () => driver, image: { dir }, storage: "memory", snapshot: "off" }); // no golden in ~/.cache
    await rt.machine.start();
    expect(rt.machine.inspect().status).toBe("running");

    const result = rt.exec("sleep 100", { reject: false });
    await vi.waitFor(() => expect(rt.state.list("process").length).toBe(1));
    const proc = rt.state.list("process")[0]!;
    expect(isTerminal(proc.inspect().status)).toBe(false);

    die(new Error("v86 worker failed: out of memory"));

    const m = rt.machine.inspect();
    expect(m.status).toBe("failed");
    expect(m.error?.code).toBe("machine-down");
    expect(m.detail.phase).toBe("down");
    await result;
    expect(proc.inspect().status).toBe("failed");
    expect(proc.inspect().error?.code).toBe("machine-down");
    await expect(rt.exec("echo hi")).rejects.toThrow();
    await rt.shutdown();
  });
});
