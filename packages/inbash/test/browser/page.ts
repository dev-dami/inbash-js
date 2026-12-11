// Browser page entry: drives the built package (dist) through window.harness.
import { create, v86Driver, type Json, type Runtime } from "../../dist/index.js";

interface BootReport {
  readonly bootMs: number;
  readonly restoreMs: number | null;
  readonly phases: readonly string[];
  readonly maxBytesFetched: number;
  readonly bytesTotal: number | null;
  readonly phase: string;
  readonly status: string;
}

let runtime: Runtime | null = null;

async function boot(scope?: string, storage: "persistent" | "memory" = "persistent", tabs?: "leader"): Promise<BootReport> {
  if (runtime !== null) throw new Error("harness: already booted");
  const t0 = performance.now();
  const rt = create({
    storage,
    ...(scope === undefined ? {} : { scope }),
    ...(tabs === undefined ? {} : { tabs }),
    image: { url: "/image/manifest.json" },
    kernel: v86Driver({ wasmUrl: "/v86.wasm" }),
  });
  runtime = rt;
  const phases: string[] = [];
  let maxBytesFetched = 0;
  let bytesTotal: number | null = null;
  const stop = rt.machine.observe((snap) => {
    const d = snap.detail;
    if (phases[phases.length - 1] !== d.phase) phases.push(d.phase);
    if (d.image.bytesFetched > maxBytesFetched) maxBytesFetched = d.image.bytesFetched;
    if (d.image.bytesTotal !== null) bytesTotal = d.image.bytesTotal;
  });
  try {
    await rt.machine.start();
  } catch (error) {
    runtime = null;
    await rt.shutdown().catch(() => undefined);
    throw error;
  } finally {
    stop();
  }
  const m = rt.machine.inspect();
  return { bootMs: Math.round(performance.now() - t0), restoreMs: m.detail.restoreMs, phases, maxBytesFetched, bytesTotal, phase: m.detail.phase, status: m.status };
}

const live = (): Runtime => {
  if (runtime === null) throw new Error("harness: not booted");
  return runtime;
};

async function exec(cmd: string): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  // The harness drives root-level setup (apk add, /root writes, any store namespace).
  const r = await live().exec(cmd, { reject: false, trust: "app" });
  return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode };
}

async function storeSet(name: string, key: string, value: Json): Promise<void> {
  await live().store(name).set(key, value);
}

async function storeGet(name: string, key: string): Promise<Json | undefined> {
  return live().store(name).get(key);
}

const role = (): string => live().role;

async function shutdown(): Promise<void> {
  const rt = runtime;
  runtime = null;
  await rt?.shutdown();
}

/** Every persisted event's seq (this and previous sessions), oldest first. */
async function historySeqs(): Promise<number[]> {
  const events = await live().events.history({ after: 0, limit: 100_000 });
  return events.map((e) => e.seq);
}

function detail(): unknown {
  return live().machine.inspect();
}

/** Artifact names in the OPFS image cache (sha256 file names). */
async function imageCache(): Promise<string[]> {
  const root = await navigator.storage.getDirectory();
  const names: string[] = [];
  for await (const [dir, handle] of (root as unknown as AsyncIterable<[string, FileSystemHandle]>)) {
    if (handle.kind !== "directory") continue;
    for await (const [name] of (handle as unknown as AsyncIterable<[string, FileSystemHandle]>)) names.push(`${dir}/${name}`);
  }
  return names;
}

/** Names of the OPFS root's entries. */
async function opfsRoot(): Promise<string[]> {
  const root = await navigator.storage.getDirectory();
  const names: string[] = [];
  for await (const [name] of (root as unknown as AsyncIterable<[string, FileSystemHandle]>)) names.push(name);
  return names;
}

(globalThis as unknown as { harness: unknown }).harness = { opfsRoot, role, boot, exec, storeSet, storeGet, shutdown, detail, imageCache, historySeqs };
