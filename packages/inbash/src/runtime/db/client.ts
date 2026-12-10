/**
 * Main-thread side of the worker protocol: a `Db` whose calls are posted to a
 * Worker (or any MessagePort-like) running `worker.ts` (built as `db.worker.js`).
 * boot() does this for `storage: "persistent"` (see opfs.ts):
 *
 *   const db = await connectDb(new Worker(new URL("./db.worker.js", import.meta.url), { type: "module" }));
 */
import type { DbRequest, DbResponse, OpenArgs } from "./protocol.ts";
import { DB_METHODS } from "./sqlite.ts";
import { DbError, type Db, type DbMethod } from "./types.ts";

export interface PortLike {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
  start?: () => void;
}

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: DbError) => void;
}

export async function connectDb(port: PortLike, open: OpenArgs = {}): Promise<Db> {
  let nextId = 1;
  let closed = false;
  const pending = new Map<number, Pending>();

  port.addEventListener("message", (event) => {
    const res = event.data as DbResponse;
    const waiter = pending.get(res.id);
    if (!waiter) return;
    pending.delete(res.id);
    if (res.ok) waiter.resolve(res.result);
    else waiter.reject(new DbError(res.error.code, res.error.message));
  });
  port.start?.();

  const call = (method: DbRequest["method"], args: readonly unknown[]): Promise<unknown> => {
    if (closed) return Promise.reject(new DbError("closed", "database is closed"));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      port.postMessage({ id, method, args });
    });
  };

  await call("open", [open]);

  const methods: Partial<Record<DbMethod, (...args: readonly unknown[]) => Promise<unknown>>> = {};
  for (const method of DB_METHODS) methods[method] = (...args) => call(method, args);
  const close = async (): Promise<void> => {
    if (closed) return;
    await call("close", []);
    closed = true;
  };
  return { ...methods, close } as unknown as Db;
}
