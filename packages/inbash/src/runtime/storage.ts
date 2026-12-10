/**
 * store: persistent app and agent state. Host-side SQLite in one worker
 * (@sqlite.org/sqlite-wasm, opfs-sahpool VFS: dedicated worker, no COOP/COEP).
 * Node uses the same SQL against an in-memory database.
 *
 *   const store = runtime.store("flights");
 *   await store.set("LOS-LHR", results, { ttl: 300 });   // ttl in seconds
 *   await store.get("LOS-LHR");
 *
 * Guest processes reach the same rows with the in-guest CLI, which becomes a
 * guest RPC and then an Op (origin guest:<processId>):
 *   inbash store get flights LOS-LHR      (prints JSON, exit 1 if missing)
 *   inbash store set flights LOS-LHR --ttl 300 < results.json
 *
 * Table: kv(ns, key, value JSON, expires_at, rev, updated_at, PK(ns, key)).
 * Expired rows are invisible to reads at once and deleted by a sweep
 * (emits store.written op "expire"). Expiry is a system action, not a user
 * Op: no op.dispatched, applied even while frozen, and the sweep never opens
 * a namespace to report it.
 */
import type { Controller, Listener, Snapshot, Unsubscribe } from "../core/controller.ts";
import type { Json } from "../core/ops.ts";

export interface Entry<T extends Json = Json> {
  readonly key: string;
  readonly value: T;
  readonly rev: number;
  readonly updatedAt: number;
  readonly expiresAt: number | null;
}

export interface SetOptions {
  /** Seconds. */
  readonly ttl?: number;
  /** Compare-and-set: write only if the current rev equals this (0 = absent). */
  readonly ifRev?: number;
}

export interface Store<T extends Json = Json> extends Controller<"store"> {
  readonly namespace: string;
  readonly get: (key: string) => Promise<T | undefined>;
  readonly entry: (key: string) => Promise<Entry<T> | undefined>;
  /**
   * Sync read of the in-memory read-through cache; undefined if never loaded.
   * Coherent with every store.written for this namespace. Throws StoreError("closed") after close.
   */
  readonly peek: (key: string) => Entry<T> | undefined;
  readonly set: (key: string, value: T, options?: SetOptions) => Promise<Entry<T>>;
  readonly delete: (key: string) => Promise<boolean>;
  readonly list: (options?: { readonly prefix?: string; readonly limit?: number }) => Promise<readonly Entry<T>[]>;
  readonly clear: () => Promise<number>;
  /** Per-key change notifications (backed by store.written events for this namespace). */
  readonly watch: (key: string, listener: Listener<Entry<T> | undefined>) => Unsubscribe;
}

export interface StoreController {
  /** Same handle per namespace while open. Opening is `start`; the handle comes back already running. */
  (namespace: string): Store;
  readonly list: () => readonly Snapshot<"store">[];
  readonly estimate: () => Promise<{ readonly usage: number; readonly quota: number; readonly persisted: boolean }>;
}

export type StoreErrorCode = "frozen" | "closed" | "conflict" | "not-json" | "quota" | "evicted";

export class StoreError extends Error {
  readonly code: StoreErrorCode;
  constructor(code: StoreErrorCode, message: string) {
    super(message);
    this.name = "StoreError";
    this.code = code;
  }
}
