/**
 * Browser storage: spawn the SQLite worker (`worker.ts`, built as `db.worker.js`
 * next to this module) and talk to it with connectDb. `storage: "persistent"`
 * opens the opfs-sahpool VFS; `storage: "memory"` (`open.memory`) an in-memory
 * database in the same worker, so the main bundle never references sqlite-wasm.
 * Closing the Db pauses the pool (persistent), then terminates the worker.
 */
import { connectDb } from "./client.ts";
import type { OpenArgs } from "./protocol.ts";
import type { Db } from "./types.ts";

/** sahpool holds OPFS sync access handles exclusively: a second tab on the same directory fails with this. */
const TAKEN = /Access Handles cannot be created|NoModificationAllowedError/;

export async function openWorkerDb(open: OpenArgs = {}, scope = "default"): Promise<Db> {
  const storage = (globalThis as { navigator?: { storage?: StorageManager } }).navigator?.storage;
  if (typeof Worker !== "function") throw new Error("browser storage needs Web Workers");
  if (open.memory !== true && typeof storage?.getDirectory !== "function") {
    throw new Error('storage "persistent" needs Web Workers and OPFS (a browser); pass storage: "memory"');
  }
  // Literal `new Worker(new URL(...), { type: "module" })`: Vite, webpack 5 and Next detect this form and bundle the worker.
  const worker = new Worker(new URL("./db.worker.js", import.meta.url), { type: "module", name: "inbash-db" });
  const failed = new Promise<never>((_resolve, reject) => {
    worker.addEventListener("error", (event) => {
      event.preventDefault();
      reject(new Error(`SQLite worker failed: ${event.message || "could not load db.worker.js"}`));
    });
  });
  failed.catch(() => {});
  let db: Db;
  try {
    db = await Promise.race([connectDb(worker, open), failed]);
  } catch (error) {
    worker.terminate();
    if (TAKEN.test(String((error as Error)?.message ?? error))) throw new Error(`scope ${scope} is open in another tab`, { cause: error });
    throw error;
  }
  const close = db.close;
  return {
    ...db,
    close: async () => {
      try {
        await close();
      } finally {
        worker.terminate();
      }
    },
  };
}
