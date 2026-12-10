/**
 * StoreHandle: one open namespace, a `store` controller. Reads go straight to
 * the db; writes go through dispatch (the controller's `write`), whose handler
 * calls back into `applySet/applyDelete/applyClear` here. Each applied write
 * commits `store.written` with the new StoreDetail, refreshes the `peek`
 * cache and fires that key's watchers, in that order.
 *
 * The handle also listens to every `store.written` from its id: one it did
 * not commit itself (another tab's write mirrored into this state) drops the
 * key from the cache at once, then re-reads it and fires its watchers.
 * Opening commits `store.opened` with the namespace's real keys and bytes.
 * Close clears the cache, the watchers and that listener; reopening
 * re-registers the same id `store:<ns>` as a new lifetime.
 */
import { defaultOnError, type RuntimeEvent } from "../../core/events.ts";
import type { Caps, Listener, StoreDetail, Unsubscribe, Verb } from "../../core/controller.ts";
import { ControllerMachine } from "../../core/machine.ts";
import type { Json, Op } from "../../core/ops.ts";
import type { StateWriter } from "../../core/state.ts";
import { DbError, toJsonText, type Db } from "../db/index.ts";
import { StoreError, type Entry, type SetOptions, type Store } from "../storage.ts";

export const STORE_CAPS: Caps<"store"> = { start: "open", pause: "freeze-writes", resume: "thaw", cancel: "close" };

/** What a dispatched store op did, handed back to the caller that dispatched it. */
export type Outcome =
  | { readonly op: "set"; readonly entry: Entry }
  | { readonly op: "delete"; readonly deleted: boolean }
  | { readonly op: "clear"; readonly count: number };

export interface HandleDeps {
  readonly state: StateWriter;
  readonly db: Db;
  readonly now: () => number;
  /** Dispatch a store op (origin local) and resolve with what its handler did. */
  readonly write: (op: Op) => Promise<Outcome>;
  /** Called once when the handle closes, so the controller forgets it. */
  readonly onClose: (handle: StoreHandle) => void;
}

const encoder = new TextEncoder();
const sizeOf = (key: string, value: Json): number => encoder.encode(key).length + encoder.encode(toJsonText(value)).length;

/** DbError codes the store surfaces as its own; anything else passes through. */
function storeErrorFrom(error: unknown): unknown {
  if (error instanceof DbError && (error.code === "not-json" || error.code === "closed")) return new StoreError(error.code, error.message);
  return error;
}

export class StoreHandle extends ControllerMachine<"store"> implements Store {
  readonly namespace: string;
  readonly #deps: HandleDeps;
  /** Read-through cache behind `peek`. */
  readonly #cache = new Map<string, Entry | undefined>();
  readonly #watchers = new Map<string, Set<Listener<Entry | undefined>>>();
  /** Byte size per live key, for StoreDetail. Filled from the db on open. */
  readonly #sizes = new Map<string, number>();
  readonly #loaded: Promise<void>;
  /** Seqs of the store.written events this handle committed, so the listener skips them. */
  readonly #own = new Set<number>();
  /** True while `#written` commits; delivery is synchronous then, unless the commit nests in another delivery. */
  #committing = false;
  #heard = false;
  readonly #unlisten: () => void;
  #bytes = 0;
  #closed = false;

  constructor(deps: HandleDeps, namespace: string) {
    const detail: StoreDetail = { namespace, keys: 0, bytes: 0, lastWriteAt: null };
    super(deps.state, { id: `store:${namespace}`, kind: "store", caps: STORE_CAPS, label: namespace, detail });
    this.namespace = namespace;
    this.#deps = deps;
    // Opening is `start`, committed now so the handle comes back running.
    this.update({ status: "running" }, [
      { type: "controller.transition", data: { verb: "start", from: "idle", to: "running", reason: "open", error: null } },
    ]);
    this.#unlisten = deps.state.events.subscribe((event) => this.#foreign(event), {
      since: deps.state.events.seq(),
      filter: { types: ["store.written"], source: this.id },
    });
    this.#loaded = deps.db.kvList(namespace).then((entries) => {
      for (const e of entries) this.#resize(e.key, sizeOf(e.key, e.value));
      if (this.#closed) return;
      const { keys, bytes } = { keys: this.#sizes.size, bytes: this.#bytes };
      this.update({ detail: { ...this.inspect().detail, keys, bytes } }, [{ type: "store.opened", data: { ns: namespace, keys, bytes } }]);
    });
    this.#loaded.catch(() => {}); // surfaced by the first write that awaits it
  }

  readonly get: Store["get"] = async (key) => (await this.entry(key))?.value;

  readonly entry: Store["entry"] = async (key) => {
    this.#assertOpen();
    const found = await this.#deps.db.kvGet(this.namespace, key);
    this.#cache.set(key, found);
    return found;
  };

  readonly peek: Store["peek"] = (key) => {
    this.#assertOpen();
    const cached = this.#cache.get(key);
    if (cached && cached.expiresAt !== null && cached.expiresAt <= this.#deps.now()) return undefined;
    return cached;
  };

  readonly list: Store["list"] = async (options) => {
    this.#assertOpen();
    const entries = await this.#deps.db.kvList(this.namespace, options);
    for (const e of entries) this.#cache.set(e.key, e);
    return entries;
  };

  readonly set: Store["set"] = async (key, value, options: SetOptions = {}) => {
    this.#assertOpen();
    try {
      toJsonText(value);
    } catch (error) {
      throw storeErrorFrom(error);
    }
    const op: Op = {
      op: "store.set",
      ns: this.namespace,
      key,
      value,
      ...(options.ttl === undefined ? {} : { ttl: options.ttl }),
      ...(options.ifRev === undefined ? {} : { ifRev: options.ifRev }),
    };
    await this.#loaded;
    const outcome = await this.#deps.write(op);
    return outcome.op === "set" ? outcome.entry : this.#unexpected(outcome);
  };

  readonly delete: Store["delete"] = async (key) => {
    this.#assertOpen();
    await this.#loaded;
    const outcome = await this.#deps.write({ op: "store.delete", ns: this.namespace, key });
    return outcome.op === "delete" ? outcome.deleted : this.#unexpected(outcome);
  };

  readonly clear: Store["clear"] = async () => {
    this.#assertOpen();
    await this.#loaded;
    const outcome = await this.#deps.write({ op: "store.clear", ns: this.namespace });
    return outcome.op === "clear" ? outcome.count : this.#unexpected(outcome);
  };

  readonly watch: Store["watch"] = (key, listener): Unsubscribe => {
    this.#assertOpen();
    const set = this.#watchers.get(key) ?? new Set();
    set.add(listener);
    this.#watchers.set(key, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.#watchers.delete(key);
    };
  };

  /** Handler side of `store.set`. */
  async applySet(key: string, value: Json, ttl: number | undefined, ifRev: number | undefined): Promise<Entry> {
    this.#assertWritable();
    const options: SetOptions = { ...(ttl === undefined ? {} : { ttl }), ...(ifRev === undefined ? {} : { ifRev }) };
    const result = await this.#deps.db.kvSet(this.namespace, key, value, options).catch((error: unknown) => {
      throw storeErrorFrom(error);
    });
    if (!result.ok) throw new StoreError("conflict", `${this.namespace}/${key}: expected rev ${ifRev ?? "?"}, found ${result.rev}`);
    await this.#loaded;
    this.#resize(key, sizeOf(key, result.entry.value));
    this.#written(key, "set", result.entry.rev, result.entry);
    return result.entry;
  }

  /** Handler side of `store.delete`. */
  async applyDelete(key: string): Promise<boolean> {
    this.#assertWritable();
    const current = await this.#deps.db.kvGet(this.namespace, key);
    if (current === undefined || !(await this.#deps.db.kvDelete(this.namespace, key))) return false;
    await this.#loaded;
    this.#resize(key, null);
    this.#written(key, "delete", current.rev, undefined);
    return true;
  }

  /** Handler side of `store.clear`. Event key is "" (the whole namespace). */
  async applyClear(): Promise<number> {
    this.#assertWritable();
    const count = await this.#deps.db.kvClear(this.namespace);
    await this.#loaded;
    const gone = [...this.#sizes.keys()];
    for (const key of gone) this.#resize(key, null);
    this.#cache.clear();
    this.#written("", "clear", 0, undefined);
    for (const key of gone) this.#notify(key, undefined);
    return count;
  }

  /** The sweep deleted this row. A system action, not a user Op: allowed while frozen. */
  async applyExpire(key: string, rev: number): Promise<void> {
    await this.#loaded;
    this.#resize(key, null);
    this.#written(key, "expire", rev, undefined);
  }

  protected effect(verb: Verb, _reason: string | null, _signal: AbortSignal): void {
    if (verb !== "cancel" || this.#closed) return;
    this.#closed = true;
    this.#unlisten();
    this.#watchers.clear();
    this.#cache.clear();
    this.#own.clear();
    this.#deps.onClose(this);
  }

  /** A store.written from this id that this handle did not commit: invalidate, re-read, notify. */
  #foreign(event: RuntimeEvent): void {
    if (this.#committing) {
      this.#heard = true;
      return;
    }
    if (event.type !== "store.written" || this.#own.delete(event.seq) || this.#closed) return;
    const { key } = event.data;
    if (key === "") {
      const known = [...new Set([...this.#cache.keys(), ...this.#watchers.keys()])];
      this.#cache.clear();
      for (const k of known) void this.#reload(k);
      return;
    }
    this.#cache.delete(key);
    void this.#reload(key);
  }

  async #reload(key: string): Promise<void> {
    try {
      const found = await this.#deps.db.kvGet(this.namespace, key);
      if (this.#closed) return;
      this.#resize(key, found ? sizeOf(key, found.value) : null);
      this.#cache.set(key, found);
      this.#notify(key, found);
    } catch (error) {
      defaultOnError(error);
    }
  }

  #written(key: string, op: "set" | "delete" | "expire" | "clear", rev: number, entry: Entry | undefined): void {
    const detail: StoreDetail = { namespace: this.namespace, keys: this.#sizes.size, bytes: this.#bytes, lastWriteAt: this.#deps.now() };
    this.#committing = true;
    this.#heard = false;
    const snapshot = this.update({ detail }, [{ type: "store.written", data: { key, op, rev } }]);
    this.#committing = false;
    if (!this.#heard) this.#own.add(snapshot.seq); // delivery was deferred: skip it by seq

    if (op === "clear") return;
    this.#cache.set(key, entry);
    this.#notify(key, entry);
  }

  #notify(key: string, entry: Entry | undefined): void {
    for (const listener of [...(this.#watchers.get(key) ?? [])]) {
      try {
        listener(entry);
      } catch (error) {
        defaultOnError(error);
      }
    }
  }

  #resize(key: string, bytes: number | null): void {
    this.#bytes -= this.#sizes.get(key) ?? 0;
    if (bytes === null) this.#sizes.delete(key);
    else {
      this.#sizes.set(key, bytes);
      this.#bytes += bytes;
    }
  }

  #assertOpen(): void {
    if (this.#closed || this.inspect().status === "cancelled") throw new StoreError("closed", `${this.id} is closed`);
  }

  #assertWritable(): void {
    this.#assertOpen();
    if (this.inspect().status === "paused") throw new StoreError("frozen", `${this.id} is frozen: writes are rejected until resume`);
  }

  #unexpected(outcome: Outcome): never {
    throw new Error(`${this.id}: unexpected ${outcome.op} outcome`);
  }
}
