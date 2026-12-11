// The runtime follows the kernel's capabilities: BootOptions.kernel is an adapter factory,
// process caps and the gate read the running adapter's caps, a kernel without snapshots
// never snapshots, and a failed restore falls back to a cold boot on a fresh adapter.
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { script } from "../../src/core/command.ts";
import { ControllerError } from "../../src/core/controller.ts";
import { KernelError } from "../../src/kernel/errors.ts";
import type { ImageManifest } from "../../src/rootfs/image.ts";
import { create } from "../../src/runtime/boot.ts";
import { FULL_CAPS, type Capabilities } from "../../src/kernel/adapter.ts";
import { createTestGuest, testAdapter, type TestAdapter } from "../../src/testing/index.ts";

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

let dir: string;
let home: string;
const savedHome = process.env.HOME;
const scope = `ka-wire-${Math.random().toString(36).slice(2)}`;
const snapDir = (): string => join(home, ".cache", "inbash", "snapshots", scope);

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "inbash-caps-"));
  home = await mkdtemp(join(tmpdir(), "inbash-home-"));
  process.env.HOME = home;
  await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
});
afterAll(async () => {
  process.env.HOME = savedHome;
  await rm(dir, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

const isUnsupported = (e: unknown): boolean => e instanceof ControllerError && e.code === "unsupported";

describe("runtime: capabilities drive behaviour", () => {
  it("signals:false -> process caps pause:false and pause rejects unsupported", async () => {
    const made: TestAdapter[] = [];
    const rt = create({
      kernel: () => {
        const a = testAdapter({ signals: false });
        a.script(script("sleep 100"), { hang: true });
        made.push(a);
        return a;
      },
      image: { dir },
      storage: "memory",
      snapshot: "off",
    });
    await rt.machine.start();
    expect(made).toHaveLength(1);
    const p = rt.exec("sleep 100", { reject: false });
    await vi.waitFor(() => expect(p.inspect().status).toBe("running"));
    expect(p.caps).toMatchObject({ pause: false, resume: false, cancel: "SIGTERM-then-SIGKILL" });
    expect(isUnsupported(await p.pause().catch((e: unknown) => e))).toBe(true);
    expect((await p.cancel()).status).toBe("cancelled");
    await rt.shutdown();
  });

  it("default caps keep pause (v86-like adapter)", async () => {
    const rt = create({
      kernel: () => {
        const a = testAdapter();
        a.script(script("sleep 100"), { hang: true });
        return a;
      },
      image: { dir },
      storage: "memory",
      snapshot: "off",
    });
    await rt.machine.start();
    const p = rt.exec("sleep 100", { reject: false });
    await vi.waitFor(() => expect(p.inspect().status).toBe("running"));
    expect(p.caps.pause).toBe("SIGSTOP");
    expect((await p.pause()).status).toBe("paused");
    await p.cancel();
    await rt.shutdown();
  });

  it("golden snapshot saved on cold boot; snapshots:false never saves or restores", async () => {
    const first = testAdapter();
    const rt = create({ kernel: () => first, image: { dir }, storage: "memory", scope });
    await rt.machine.start();
    expect(first.calls()).toMatchObject({ boot: 1, save: 1 });
    await vi.waitFor(async () => expect((await readdir(snapDir()).catch(() => [])).length).toBeGreaterThan(0));
    await rt.shutdown();

    const noSnap = testAdapter({ snapshots: false });
    const rt2 = create({ kernel: () => noSnap, image: { dir }, storage: "memory", scope });
    await rt2.machine.start();
    expect(noSnap.calls()).toMatchObject({ boot: 1, restore: 0, save: 0 });
    expect(rt2.machine.inspect().status).toBe("running");
    await rt2.shutdown();
  });

  it.each([
    ["a failed restore (retried once, then rejected)", () => new KernelError("state-mismatch", "broken snapshot"), 3],
    ["a restore timeout (blob kept, no retry)", () => new KernelError("boot-timeout", "handshake timed out"), 2],
  ])("%s cold-boots on a fresh adapter from the factory", async (_name, failure, minAdapters) => {
    // Own scope; seed a golden snapshot first so the restore path is actually taken.
    const ownScope = `${scope}-restore-${minAdapters}`;
    const seed = testAdapter();
    const seedRt = create({ kernel: () => seed, image: { dir }, storage: "memory", scope: ownScope });
    await seedRt.machine.start();
    const ownSnapDir = join(home, ".cache", "inbash", "snapshots", ownScope);
    await vi.waitFor(async () => expect((await readdir(ownSnapDir).catch(() => [])).length).toBeGreaterThan(0));
    await seedRt.shutdown();

    const made: TestAdapter[] = [];
    const rt = create({
      kernel: () => {
        const a = testAdapter();
        a.script(script("echo hi"), { stdout: "hi\n" });
        // Every restore fails, so the retry (a fresh adapter too) fails and the boot ends up cold.
        Object.assign(a, { restore: async () => Promise.reject(failure()) });
        made.push(a);
        return a;
      },
      image: { dir },
      storage: "memory",
      scope: ownScope,
    });
    await rt.machine.start();
    expect(rt.machine.inspect().status).toBe("running");
    expect(made.length).toBeGreaterThanOrEqual(minAdapters);
    // A v86 that failed a restore is in an unknown state: every failed adapter is destroyed, never booted,
    // and the cold boot happens on the last, fresh one.
    for (const failed of made.slice(0, -1)) expect(failed.calls()).toMatchObject({ boot: 0, destroy: 1 });
    expect(made.at(-1)!.calls().boot).toBe(1);
    expect(await rt.exec("echo hi")).toMatchObject({ stdout: "hi\n", exitCode: 0 });
    await rt.shutdown();
  });

  it("one adapter instance cannot fall back: failed restore fails the start with a clear error", async () => {
    const a = testAdapter();
    Object.assign(a, { restore: async () => Promise.reject(new KernelError("state-mismatch", "broken snapshot")) });
    const rt = create({ kernel: a, image: { dir }, storage: "memory", scope });
    await expect(rt.machine.start()).rejects.toThrow(/already booted once; pass a factory/);
    await rt.shutdown().catch(() => {});
  });
});

describe("runtime: injected guest reports capabilities", () => {
  const boot = async (caps?: Partial<Capabilities>) => {
    const guest = createTestGuest();
    guest.script(script("sleep 100"), { hang: true });
    const rt = create({ kernel: { guest: caps ? { ...guest, caps: { ...FULL_CAPS, ...caps } } : guest }, storage: "memory", snapshot: "off" });
    await rt.machine.start();
    return rt;
  };

  it("a plain TestGuest: pause/resume are available", async () => {
    const rt = await boot();
    const p = rt.exec("sleep 100", { reject: false });
    await vi.waitFor(() => expect(p.inspect().status).toBe("running"));
    expect(p.caps).toMatchObject({ pause: "SIGSTOP", resume: "SIGCONT" });
    await p.pause();
    await p.resume();
    await p.cancel();
    await rt.shutdown();
  });

  it("a guest declaring signals:false: pause rejects unsupported", async () => {
    const rt = await boot({ signals: false });
    const p = rt.exec("sleep 100", { reject: false });
    await vi.waitFor(() => expect(p.inspect().status).toBe("running"));
    expect(p.caps).toMatchObject({ pause: false, resume: false });
    expect(isUnsupported(await p.pause().catch((e: unknown) => e))).toBe(true);
    await p.cancel();
    await rt.shutdown();
  });
});
