/**
 * Dedicated worker entry: SQLite on the opfs-sahpool VFS (needs a worker, not
 * COOP/COEP). Start with `new Worker(new URL("./worker.ts", import.meta.url), { type: "module" })`
 * and talk to it through `connectDb`. sahpool is exclusive per origin, so only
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
  const pool = await sqlite3.installOpfsSAHPoolVfs({ name: "inbash-sahpool", directory });
  return openCore(new pool.OpfsSAHPoolDb(filename), Date.now);
});

scope.onmessage = (event) => {
  void handle(event.data).then((response) => scope.postMessage(response));
};
