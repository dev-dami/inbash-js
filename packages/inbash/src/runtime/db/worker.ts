/**
 * Dedicated worker entry, built as `db.worker.js`: SQLite on the opfs-sahpool
 * VFS (needs a worker, not COOP/COEP). opfs.ts starts it with
 * `new Worker(new URL("./db.worker.js", import.meta.url), { type: "module" })`
 * and talks to it through `connectDb`. sahpool is exclusive per origin, so only
 * the leader tab may open it.
 */
import { createHandler } from "./protocol.ts";
import { loadSqlite, openCore } from "./sqlite.ts";

interface WorkerScope {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage(message: unknown): void;
}

const scope = globalThis as unknown as WorkerScope;

const handle = createHandler(async ({ filename = "/inbash.sqlite3", directory = ".inbash" }) => {
  const sqlite3 = await loadSqlite();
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
