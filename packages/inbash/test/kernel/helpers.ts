// Test helpers for the kernel project: load images/alpine/dist and boot a real machine.
import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { Command, Script } from "../../src/core/command.ts";
import type { ImageManifest, ResolvedImage } from "../../src/rootfs/image.ts";
import { v86Driver, type KernelDriver } from "../../src/kernel/driver.ts";
import { agentGuest, type Guest, type GuestExit } from "../../src/kernel/guest.ts";

export const DIST = fileURLToPath(new URL("../../../../images/alpine/dist", import.meta.url));
export const MEMORY = 128 * 1024 * 1024;

export function distImage(dir = DIST): ResolvedImage {
  if (!existsSync(join(dir, "manifest.json"))) throw new Error(`no image at ${dir}: run images/alpine/build.sh`);
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as ImageManifest;
  return {
    manifest,
    load: async (artifact) => {
      const b = readFileSync(join(dir, artifact.path));
      const sha = createHash("sha256").update(b).digest("hex");
      if (sha !== artifact.sha256) throw new Error(`${artifact.path}: sha256 ${sha} != ${artifact.sha256}`);
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
    },
  };
}

/** Script command without K2's sh/render (stubs at K1 time): template text only, no holes. */
export const script = (source: string, stdin?: string): Script => ({
  kind: "script",
  template: [source],
  args: [],
  ...(stdin === undefined ? {} : { stdin }),
});

/** Test-only renderer: K1 tests use hole-free scripts, so render is the template text. */
export const renderTemplate = (c: Command): string => {
  if (c.kind !== "script" || c.args.length > 0) throw new Error("test render: hole-free scripts only");
  return c.template.join("");
};

export interface Machine {
  readonly driver: KernelDriver;
  readonly guest: Guest;
  readonly bootMs: number;
}

export async function bootMachine(state?: ArrayBuffer, driverOptions?: { readonly kickHook?: boolean }): Promise<Machine> {
  const driver = await v86Driver(driverOptions)();
  const guest = agentGuest(driver, { render: renderTemplate });
  const t0 = performance.now();
  await driver.boot({ image: distImage(), memoryBytes: MEMORY, network: { mode: "gateway" }, ...(state ? { state } : {}) });
  return { driver, guest, bootMs: performance.now() - t0 };
}

export interface RunResult extends GuestExit {
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutBytes: number;
  readonly ms: number;
}

let seq = 0;
export async function run(guest: Guest, source: string, stdin?: string, trust?: "agent" | "app"): Promise<RunResult> {
  const t0 = performance.now();
  const h = guest.spawn({ id: `t${++seq}`, command: script(source, stdin), ...(trust ? { trust } : {}) });
  const out: Uint8Array[] = [];
  const err: Uint8Array[] = [];
  let next = { stdout: 0, stderr: 0 };
  h.onOutput((stream, bytes, offset) => {
    if (offset !== next[stream]) throw new Error(`${stream} offset ${offset} != expected ${next[stream]}`);
    next = { ...next, [stream]: offset + bytes.length };
    (stream === "stdout" ? out : err).push(bytes);
  });
  const exit = await h.exit;
  const dec = (parts: Uint8Array[]): string => Buffer.concat(parts).toString("utf8");
  return { ...exit, stdout: dec(out), stderr: dec(err), stdoutBytes: next.stdout, ms: performance.now() - t0 };
}
