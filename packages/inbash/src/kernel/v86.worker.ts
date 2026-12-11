/**
 * Dedicated module worker entry for the browser kernel (built as
 * `v86.worker.js`). `kernel/worker-driver.ts` starts it with
 * `new Worker(new URL("./v86.worker.js", import.meta.url), { type: "module" })`.
 * It runs the in-process v86 driver and relays its serial and bulk deliveries
 * in arrival order; the message types live in worker-driver.ts.
 *
 * Bundling note: this is the only entry that imports `v86`. The package build
 * (tsdown.config.ts) bundles v86 into `dist/v86.worker.js` with libv86.mjs's guarded
 * Node probes (`node:crypto`, `node:fs/promises`, `crypto`, `fs`, `perf_hooks`)
 * replaced by empty stubs, so app bundlers see a self-contained worker with no
 * Node imports and no imports back into the main-thread chunks. It imports only
 * `errors.ts` and `v86-driver.ts` (never `driver.ts` or `worker-driver.ts`, which
 * holds `new Worker(new URL("./v86.worker.js", ...))`): `pnpm check:graph` fails otherwise.
 */
import type { Artifact, ResolvedImage } from "../rootfs/image.ts";
import type { KernelDriver } from "./driver.ts";
import { KernelError } from "./errors.ts";
import { createV86Driver } from "./v86-driver.ts";
import type { FromWorker, SerializedError, ToWorker } from "./worker-driver.ts";

interface WorkerScope {
  onmessage: ((event: MessageEvent<ToWorker>) => void) | null;
  postMessage(message: FromWorker, transfer?: Transferable[]): void;
}

const scope = globalThis as unknown as WorkerScope;
let driver: KernelDriver | null = null;

const serialize = (error: unknown): SerializedError =>
  error instanceof KernelError ? { message: error.message, code: error.code } : { message: error instanceof Error ? error.message : String(error) };

async function handle(msg: Exclude<ToWorker, { readonly t: "serial" }>): Promise<ArrayBuffer | undefined> {
  if (msg.t === "boot") {
    if (driver !== null) throw new Error("v86 worker: already booted");
    const d = createV86Driver({ wasmUrl: msg.wasmUrl, loadV86: () => import("v86") });
    driver = d;
    d.onSerial((chunk) => scope.postMessage({ t: "serial", chunk }));
    for (const port of [0, 1]) {
      d.onBulk((bytes) => {
        // Own the bytes so the buffer can be transferred, not cloned.
        const copy = bytes.slice();
        scope.postMessage({ t: "bulk", port, bytes: copy }, [copy.buffer]);
      }, port);
    }
    const image: ResolvedImage = {
      manifest: msg.manifest,
      load: async (artifact: Artifact) => {
        const buffer = msg.files[artifact.path];
        if (buffer === undefined) throw new Error(`v86 worker: ${artifact.path} was not sent`);
        return buffer;
      },
    };
    await d.boot({ image, memoryBytes: msg.memoryBytes, network: msg.network, ...(msg.state === undefined ? {} : { state: msg.state }) });
    return undefined;
  }
  if (driver === null) {
    if (msg.t === "call" && msg.method === "destroy") return undefined;
    throw new KernelError("boot-timeout", "kernel not booted");
  }
  if (msg.t === "bulk-write") {
    await driver.bulkWrite(msg.port, msg.bytes);
    return undefined;
  }
  if (msg.method === "saveState") return driver.saveState();
  if (msg.method === "halt") await driver.halt();
  else if (msg.method === "run") await driver.run();
  else await driver.destroy();
  return undefined;
}

scope.onmessage = (event) => {
  const msg = event.data;
  if (msg.t === "serial") {
    try {
      driver?.serialWrite(msg.data);
    } catch {
      // The main side checks liveness before posting; a write racing destroy is dropped.
    }
    return;
  }
  void handle(msg).then(
    (value) => scope.postMessage({ t: "reply", id: msg.id, ok: true, ...(value === undefined ? {} : { value }) }, value === undefined ? [] : [value]),
    (error: unknown) => scope.postMessage({ t: "reply", id: msg.id, ok: false, error: serialize(error) }),
  );
};
