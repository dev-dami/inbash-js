/**
 * The store primitive: `runtime.store(ns)` plus the op handlers, the TTL sweep
 * and the host side of guest `inbash store` calls. The boot card merges
 * `handlers` into the runtime's OpHandlers and wires `guestRpc` to Guest.onRpc.
 *
 * Writes always travel: handle.set -> dispatch(envelope) -> op.dispatched ->
 * handler -> handle.applySet -> db -> store.written. The handler routes by
 * namespace to the open handle (opening one if needed), so guest writes and
 * replayed envelopes follow the same path as local ones. `ifRev` rides on the
 * Op itself, so a cloned or replayed envelope keeps its compare-and-set.
 *
 * Expiry is a system action, not a user Op: the sweep deletes expired rows
 * and commits `store.written` op "expire" with no `op.dispatched`. An open
 * handle applies it (even while frozen); an unopened or closed namespace is
 * never opened for it.
 */
import { serializeError } from "../../core/controller.ts";
import type { ControllerId, Snapshot } from "../../core/controller.ts";
import { defaultOnError } from "../../core/events.ts";
import { envelope, type Dispatch, type Op, type OpEnvelope, type OpHandlers } from "../../core/ops.ts";
import type { StateWriter } from "../../core/state.ts";
import type { GuestRpcResult } from "../../kernel/guest.ts";
import type { Db } from "../db/index.ts";
import type { StoreController } from "../storage.ts";
import { entryJson, guestStoreRequest, type StoreRpcCall } from "./guest.ts";
import { StoreHandle, type Outcome } from "./handle.ts";

export type StoreHandlers = Pick<OpHandlers, "store.set" | "store.delete" | "store.clear">;

export interface StoreRuntimeOptions {
  readonly state: StateWriter;
  readonly db: Db;
  /** The runtime's dispatch (late-bound is fine: it is only called on writes). */
  readonly dispatch: Dispatch;
  /** Same clock as the db. Default Date.now. */
  readonly now?: () => number;
  /** TTL sweep interval in ms; 0 disables the timer (call `sweep` yourself). Default 30_000. */
  readonly sweepMs?: number;
  /**
   * Source of `store.written` expire events for a namespace with no open
   * handle, when it has no past `store:<ns>` controller (usually the runtime's
   * dispatch source, e.g. "machine:main"). Without one such expiries are silent.
   */
  readonly source?: ControllerId;
}

export interface StoreRuntime {
  readonly store: StoreController;
  readonly handlers: StoreHandlers;
  /** Delete expired rows now; each emits `store.written` op "expire". Returns the count. */
  readonly sweep: () => Promise<number>;
  /** Host side of guest `inbash store get|set|delete|list`. */
  readonly guestRpc: (call: StoreRpcCall) => Promise<GuestRpcResult>;
  /** Stop the sweep timer. */
  readonly dispose: () => void;
}

export function createStoreRuntime(options: StoreRuntimeOptions): StoreRuntime {
  const { state, db } = options;
  const now = options.now ?? Date.now;
  const open = new Map<string, StoreHandle>();
  /** Outcomes for envelopes this runtime dispatched itself, by envelope id (plain data, survives cloning). */
  const waiting = new Map<string, Outcome | undefined>();

  const run = async (env: OpEnvelope): Promise<Outcome> => {
    waiting.set(env.id, undefined);
    try {
      await options.dispatch(env);
      const outcome = waiting.get(env.id);
      if (outcome === undefined) throw new Error(`store op ${env.op.op} finished without an outcome`);
      return outcome;
    } finally {
      waiting.delete(env.id);
    }
  };

  const handle = (namespace: string): StoreHandle => {
    const current = open.get(namespace);
    if (current) return current;
    const deps = {
      state,
      db,
      now,
      write: (op: Op) => run(envelope(op, "local", now())),
      onClose: (closed: StoreHandle) => {
        if (open.get(namespace) === closed) open.delete(namespace);
      },
    };
    const created = new StoreHandle(deps, namespace);
    open.set(namespace, created);
    return created;
  };

  const settle = (env: OpEnvelope, outcome: Outcome): void => {
    if (waiting.has(env.id)) waiting.set(env.id, outcome);
  };

  const handlers: StoreHandlers = {
    "store.set": async (op, env) => {
      const target = handle(op.ns);
      const entry = await target.applySet(op.key, op.value, op.ttl, op.ifRev);
      settle(env, { op: "set", entry });
      return target.id;
    },
    "store.delete": async (op, env) => {
      const target = handle(op.ns);
      settle(env, { op: "delete", deleted: await target.applyDelete(op.key) });
      return target.id;
    },
    "store.clear": async (op, env) => {
      const target = handle(op.ns);
      settle(env, { op: "clear", count: await target.applyClear() });
      return target.id;
    },
  };

  const sweep = async (): Promise<number> => {
    const expired = await db.kvSweep();
    for (const row of expired) {
      const target = open.get(row.ns);
      if (target) {
        await target.applyExpire(row.key, row.rev);
        continue;
      }
      const past: ControllerId = `store:${row.ns}`;
      const source = state.get(past) ? past : options.source;
      if (source !== undefined) state.commit(source, {}, [{ type: "store.written", data: { ns: row.ns, key: row.key, op: "expire", rev: row.rev } }]);
    }
    return expired.length;
  };

  const estimate: StoreController["estimate"] = async () => {
    const storage = typeof navigator === "undefined" ? undefined : (navigator as Partial<Navigator>).storage;
    if (storage?.estimate) {
      const { usage = 0, quota = 0 } = await storage.estimate();
      const persisted = storage.persisted ? await storage.persisted() : false;
      return { usage, quota, persisted };
    }
    const usage = [...open.values()].reduce((sum, h) => sum + h.inspect().detail.bytes, 0);
    return { usage, quota: Number.MAX_SAFE_INTEGER, persisted: false };
  };

  const store: StoreController = Object.assign((namespace: string) => handle(namespace), {
    list: (): readonly Snapshot<"store">[] => [...open.values()].map((h) => h.inspect()),
    estimate,
  });

  const guestRpc = async (call: StoreRpcCall): Promise<GuestRpcResult> => {
    try {
      const request = guestStoreRequest(call, now());
      if (request.kind === "get") {
        const found = await handle(request.ns).entry(request.key);
        return found ? { ok: true, value: found.value } : { ok: false, code: "not-found", message: `${request.ns}/${request.key} not found` };
      }
      if (request.kind === "list") {
        const entries = await handle(request.ns).list(request.prefix === undefined ? {} : { prefix: request.prefix });
        return { ok: true, value: entries.map(entryJson) };
      }
      const outcome = await run(request.envelope);
      if (outcome.op === "set") return { ok: true, value: entryJson(outcome.entry) };
      return { ok: true, value: outcome.op === "delete" ? outcome.deleted : outcome.count };
    } catch (error) {
      const { code, message } = serializeError(error);
      return { ok: false, code, message };
    }
  };

  const sweepMs = options.sweepMs ?? 30_000;
  const timer = sweepMs > 0 ? setInterval(() => void sweep().catch(defaultOnError), sweepMs) : null;
  (timer as { unref?: () => void } | null)?.unref?.();

  return {
    store,
    handlers,
    sweep,
    guestRpc,
    dispose: () => {
      if (timer !== null) clearInterval(timer);
    },
  };
}
