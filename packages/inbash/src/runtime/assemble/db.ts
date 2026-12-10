/**
 * Db selection for boot(), behind a lazy proxy. create() opens nothing: every call on
 * `db` waits until machine.start() (prepare) calls `open()`.
 *
 * Selection: an injected db wins (snapshot boot, Node tests sharing one Db). Otherwise
 * Node opens an in-process memory db (sqlite-wasm via opaqueImport); browsers run SQLite
 * only in the db worker, persistent (OPFS) or memory, so sqlite-wasm never enters the
 * main bundle.
 */
import { createMemoryDb, type Db } from "../db/index.ts";
import { openWorkerDb } from "../db/opfs.ts";

export interface DbOpeners {
  readonly memory: () => Promise<Db>;
  readonly worker: typeof openWorkerDb;
}

export interface LazyDbOptions {
  /** Use this db instead of opening one. It belongs to the caller: `owned` is false. */
  readonly injected?: Db | undefined;
  readonly node: boolean;
  readonly storage: "persistent" | "memory";
  readonly scope: string;
  /** Resolved against `location.href` at open time. */
  readonly sqliteWasmUrl?: string | undefined;
  /** Runs on the opened db before `ready` resolves (the event seq rebase). */
  readonly afterOpen: (db: Db) => Promise<void>;
  /** Defaults to createMemoryDb / openWorkerDb; tests pass fakes. */
  readonly openers?: DbOpeners;
}

export interface LazyDb {
  /** Every method waits for `ready`, then calls the real db. */
  readonly db: Db;
  /** Resolves after open + afterOpen; rejects when the open fails. */
  readonly ready: Promise<Db>;
  /** Opens once; later calls return the same promise. */
  readonly open: () => Promise<Db>;
  /** The open promise, or null before `open()` was called. */
  readonly opened: () => Promise<Db> | null;
  /** False for an injected db: the runtime never closes it. */
  readonly owned: boolean;
}

const defaultOpeners: DbOpeners = { memory: () => createMemoryDb(), worker: openWorkerDb };

export function createLazyDb(options: LazyDbOptions): LazyDb {
  const openers = options.openers ?? defaultOpeners;
  let opened: Promise<Db> | null = null;
  let resolveDb!: (db: Db) => void;
  let rejectDb!: (error: unknown) => void;
  const ready = new Promise<Db>((resolve, reject) => ((resolveDb = resolve), (rejectDb = reject)));
  ready.catch(() => {});

  const select = (): Promise<Db> => {
    if (options.injected !== undefined) return Promise.resolve(options.injected);
    if (options.node) return openers.memory();
    const wasm =
      options.sqliteWasmUrl === undefined
        ? {}
        : { wasmUrl: new URL(options.sqliteWasmUrl, (globalThis as { location?: { href: string } }).location?.href).href };
    const { storage, scope } = options;
    return openers.worker(
      storage === "persistent" ? { directory: scope === "default" ? ".inbash" : `.inbash-${scope}`, ...wasm } : { memory: true, ...wasm },
      scope,
    );
  };

  const open = (): Promise<Db> => {
    if (opened === null) {
      opened = select().then(async (d) => {
        await options.afterOpen(d);
        return d;
      });
      opened.then(resolveDb, rejectDb);
    }
    return opened;
  };

  const db = new Proxy({} as Db, {
    get: (_target, key) =>
      typeof key !== "string" || key === "then"
        ? undefined
        : async (...args: unknown[]) => {
            const real = (await ready) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
            return real[key]!(...args);
          },
  });

  return { db, ready, open, opened: () => opened, owned: options.injected === undefined };
}
