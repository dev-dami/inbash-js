/**
 * Message protocol between the main thread (`connectDb`) and the dedicated
 * worker (`worker.ts`). One request, one response, matched by `id`.
 * The first request must be `open`; `close` ends the session.
 */
import { isDbMethod, type SqliteDb } from "./sqlite.ts";
import { DbError, type DbApi, type DbErrorCode, type DbMethod } from "./types.ts";

export interface OpenArgs {
  /** Database file inside the sahpool. Default "/inbash.sqlite3". */
  readonly filename?: string;
  /** OPFS directory for the sahpool. Default ".inbash". */
  readonly directory?: string;
  /** In-memory database inside the worker (browser `storage: "memory"`); no OPFS. */
  readonly memory?: boolean;
  /**
   * Absolute URL of sqlite-wasm's `sqlite3.wasm`. Default: `sqlite3.wasm` next to
   * `db.worker.js` (`new URL("sqlite3.wasm", import.meta.url)`, which app bundlers
   * rewrite to an emitted asset; the package ships the file in dist/).
   */
  readonly wasmUrl?: string;
}

export type DbRequest =
  | { readonly id: number; readonly method: "open"; readonly args: readonly [OpenArgs] }
  | { readonly id: number; readonly method: "close"; readonly args: readonly [] }
  | { [K in DbMethod]: { readonly id: number; readonly method: K; readonly args: Parameters<DbApi[K]> } }[DbMethod];

export type DbResponse =
  | { readonly id: number; readonly ok: true; readonly result: unknown }
  | { readonly id: number; readonly ok: false; readonly error: { readonly code: DbErrorCode; readonly message: string } };

/** An open connection plus how to release what backs it (e.g. OPFS handles). */
export interface Opened {
  readonly db: SqliteDb;
  /** Runs after `db.close()` on `close`. The worker pauses the sahpool VFS here. */
  readonly release?: () => void | Promise<void>;
}

export type Opener = (args: OpenArgs) => Promise<Opened>;

interface Parsed {
  readonly id: number;
  readonly method: string;
  readonly args: readonly unknown[];
}

function parse(message: unknown): Parsed | DbResponse {
  if (typeof message !== "object" || message === null) return fail(-1, "bad-request", "message is not an object");
  const { id, method, args } = message as { readonly id?: unknown; readonly method?: unknown; readonly args?: unknown };
  const safeId = typeof id === "number" && Number.isSafeInteger(id) ? id : -1;
  if (safeId === -1) return fail(-1, "bad-request", "id must be an integer");
  if (typeof method !== "string" || !Array.isArray(args)) return fail(safeId, "bad-request", "method and args are required");
  return { id: safeId, method, args: args as readonly unknown[] };
}

function fail(id: number, code: DbErrorCode, message: string): DbResponse {
  return { id, ok: false, error: { code, message } };
}

function toFailure(id: number, error: unknown): DbResponse {
  if (error instanceof DbError) return fail(id, error.code, error.message);
  return fail(id, "sqlite", error instanceof Error ? error.message : String(error));
}

/**
 * The worker's message handler, separate from `self` so it runs in Node.
 * `open` is idempotent; requests before `open` fail "closed".
 */
export function createHandler(open: Opener): (message: unknown) => Promise<DbResponse> {
  let core: Promise<Opened> | undefined;
  return async (message) => {
    const req = parse(message);
    if ("ok" in req) return req;
    const { id, method, args } = req;
    try {
      if (method === "open") {
        core ??= open((args[0] ?? {}) as OpenArgs);
        return { id, ok: true, result: (await core).db.schemaVersion() };
      }
      if (method !== "close" && !isDbMethod(method)) return fail(id, "bad-request", `unknown method ${method}`);
      if (!core) return fail(id, "closed", "database is not open");
      const { db, release } = await core;
      if (method === "close") {
        core = undefined;
        db.close();
        await release?.();
        return { id, ok: true, result: null };
      }
      const fn = db[method] as (...a: readonly unknown[]) => unknown;
      return { id, ok: true, result: Reflect.apply(fn, db, args) };
    } catch (error) {
      if (method === "open") core = undefined;
      return toFailure(id, error);
    }
  };
}
