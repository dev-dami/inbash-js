/**
 * Dedicated worker entry, built as `db.worker.js`: one self-contained file with
 * sqlite-wasm bundled in (tsdown's db.worker config), so app bundlers reach
 * sqlite-wasm only through this worker and never from the main bundle.
 * opfs.ts spawns it as a module Worker (URL `./db.worker.js` relative to
 * itself) and talks to it through `connectDb`.
 *
 * "persistent": SQLite on the opfs-sahpool VFS (needs a worker, not COOP/COEP).
 * sahpool is exclusive per origin, so only the leader tab may open it.
 * "memory" (`open.memory`): an in-memory database, gone when the worker ends.
 */
import sqlite3InitModule, { type Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import { createHandler } from "./protocol.ts";
import { openCore, openMemoryCore } from "./sqlite.ts";

interface WorkerScope {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage(message: unknown): void;
}

const scope = globalThis as unknown as WorkerScope;

let module: Promise<Sqlite3Static> | undefined;
function loadSqlite(wasmUrl: string | undefined): Promise<Sqlite3Static> {
  // locateFile only when the app moved sqlite3.wasm; otherwise sqlite-wasm's own
  // `new URL("sqlite3.wasm", import.meta.url)` (next to this file) applies.
  const init = sqlite3InitModule as unknown as (opts?: { locateFile?: (path: string) => string }) => Promise<Sqlite3Static>;
  module ??= init(wasmUrl === undefined ? undefined : { locateFile: () => wasmUrl });
  return module;
}

const handle = createHandler(async ({ filename = "/inbash.sqlite3", directory = ".inbash", memory = false, wasmUrl }) => {
  const sqlite3 = await loadSqlite(wasmUrl);
  if (memory) return { db: openMemoryCore(sqlite3, Date.now) };
  // Installing again returns the same pool; a pool paused by an earlier close
  // must be unpaused before it can open files.
  const pool = await sqlite3.installOpfsSAHPoolVfs({ name: "inbash-sahpool", directory });
  if (pool.isPaused()) await pool.unpauseVfs();
  // pauseVfs() releases the OPFS sync access handles (so another tab can take
  // the pool) without terminating this worker.
  return { db: openCore(new pool.OpfsSAHPoolDb(filename), Date.now), release: () => void pool.pauseVfs() };
});

scope.onmessage = (event) => {
  void handle(event.data).then((response) => scope.postMessage(response));
};
