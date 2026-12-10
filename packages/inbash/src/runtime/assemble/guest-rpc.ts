/**
 * The router for calls from the in-guest `inbash` CLI. A guest reaches exactly two
 * things: the store (store.* calls, mapped and validated by the store runtime) and the
 * net gateway (net.fetch, under origin `guest:<processId>` so policy applies). It has
 * no dispatch and no handler table, so a guest can never reach control ops, exec or cron.
 *
 * Policy (ARCHITECTURE.md §11), from the caller the exec spawn table resolved:
 *  - app callers: unchanged (any store namespace, the guest allowlist for net).
 *  - agent callers: only store.get/set/delete/list on a namespace in `grants.store`, and
 *    net.fetch to an origin in `grants.net` (the gateway still applies the guest
 *    allowlist, so the effective set is the intersection). Any other call is denied.
 *    Each run has a token bucket (default 20/s, burst 40; `grants.rate` sets the rate).
 * A denial answers `{ ok: false, code: "denied" | "rate-limited", message }` (the CLI
 * prints `inbash: <code>: <message>` and exits 1) and commits `op.rejected` on `source`
 * with origin `guest:<processId>` and the caller's trust and grants on the envelope.
 * Reads (store.get/list) and unknown calls have no Op: the envelope carries the call's shape.
 */
import type { ControllerId } from "../../core/controller.ts";
import { envelope, type Json, type Op, type OpEnvelope, type RequestSpec } from "../../core/ops.ts";
import type { StateWriter } from "../../core/state.ts";
import type { GuestRpc, GuestRpcResult } from "../../kernel/guest.ts";
import type { ExecRpcRouter, RpcCaller } from "../exec/index.ts";
import type { Net } from "../net/index.ts";
import { isStoreRpc, type StoreRuntime } from "../store/index.ts";

const METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const STORE_CALLS: ReadonlySet<string> = new Set(["store.get", "store.set", "store.delete", "store.list"]);

/** Per-run guest RPC rate for agent callers. */
export interface GuestRpcRate {
  /** Tokens added per second. `grants.rate` overrides it per process. */
  readonly perSecond: number;
  /** Bucket size (calls allowed at once). With `grants.rate`, twice the rate. */
  readonly burst: number;
}

export const DEFAULT_GUEST_RATE: GuestRpcRate = Object.freeze({ perSecond: 20, burst: 40 });

/** Buckets kept before idle (full) ones are pruned. */
const MAX_BUCKETS = 1_024;

export interface GuestRpcDeps {
  readonly store: Pick<StoreRuntime, "guestRpc">;
  readonly net: Pick<Net, "submit">;
  /** Where `op.rejected` is committed for denials. */
  readonly state: Pick<StateWriter, "commit">;
  readonly source: ControllerId;
  readonly rate?: Partial<GuestRpcRate> | undefined;
  readonly now?: () => number;
}

interface Bucket {
  tokens: number;
  at: number;
}

class Denied {
  constructor(
    readonly code: "denied" | "rate-limited",
    readonly message: string,
  ) {}
}

export function createGuestRpc({ store, net, state, source, rate, now = Date.now }: GuestRpcDeps): ExecRpcRouter {
  const base: GuestRpcRate = {
    perSecond: rate?.perSecond ?? DEFAULT_GUEST_RATE.perSecond,
    burst: rate?.burst ?? DEFAULT_GUEST_RATE.burst,
  };
  const buckets = new Map<string, Bucket>();

  const limitOf = (caller: RpcCaller): GuestRpcRate =>
    caller.grants.rate === undefined ? base : { perSecond: caller.grants.rate, burst: Math.max(1, Math.ceil(caller.grants.rate * 2)) };

  const take = (caller: RpcCaller): boolean => {
    const { perSecond, burst } = limitOf(caller);
    const key = caller.processId ?? "unknown";
    const t = now();
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      if (buckets.size >= MAX_BUCKETS) prune(t);
      bucket = { tokens: burst, at: t };
      buckets.set(key, bucket);
    }
    bucket.tokens = Math.min(burst, bucket.tokens + ((t - bucket.at) / 1000) * perSecond);
    bucket.at = t;
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  };

  /** Drop buckets that would be full by now (idle long enough to carry no state). */
  const prune = (t: number): void => {
    for (const [key, b] of buckets) if (b.tokens + ((t - b.at) / 1000) * base.perSecond >= base.burst) buckets.delete(key);
  };

  const check = (request: GuestRpc, caller: RpcCaller): Denied | null => {
    const call = (request as { call?: unknown }).call;
    if (typeof call === "string" && STORE_CALLS.has(call)) {
      const ns = (request as { ns?: unknown }).ns;
      if (typeof ns !== "string" || !(caller.grants.store ?? []).includes(ns)) {
        return new Denied("denied", `store namespace ${JSON.stringify(ns)} is not granted to this process`);
      }
    } else if (call === "net.fetch") {
      const origin = originOf((request as { url?: unknown }).url);
      if (origin === null || !(caller.grants.net ?? []).includes(origin)) {
        return new Denied("denied", `net origin ${origin ?? "(invalid url)"} is not granted to this process`);
      }
    } else {
      return new Denied("denied", `call ${JSON.stringify(call)} is not allowed for agent processes`);
    }
    if (!take(caller)) return new Denied("rate-limited", `guest RPC rate limit exceeded (${limitOf(caller).perSecond}/s)`);
    return null;
  };

  const reject = (request: GuestRpc, caller: RpcCaller, denied: Denied): GuestRpcResult => {
    const env: OpEnvelope = {
      ...envelope(opOf(request), `guest:${caller.processId ?? "unknown"}`, now()),
      trust: caller.trust,
      grants: caller.grants,
    };
    state.commit(source, {}, [
      { type: "op.rejected", data: { envelope: env, error: { name: "GuestRpcError", code: denied.code, message: denied.message } } },
    ]);
    return { ok: false, code: denied.code, message: denied.message };
  };

  return async (processId, request, caller) => {
    if (caller.trust === "agent") {
      const denied = check(request, caller);
      if (denied !== null) return reject(request, caller, denied);
    }
    if (isStoreRpc(request)) return store.guestRpc({ n: 0, from: processId, rpc: request });
    const method = request.method.toUpperCase();
    if (!METHODS.has(method)) return { ok: false, code: "bad-request", message: `unsupported method ${request.method}` };
    const spec: RequestSpec = {
      url: request.url,
      method: method as NonNullable<RequestSpec["method"]>,
      headers: request.headers,
      ...(request.body === undefined ? {} : { body: request.body }),
    };
    const res = await net.submit(spec, `guest:${processId ?? "unknown"}`);
    const value: Json = { status: res.status, headers: res.headers.map(([k, v]) => [k, v]), body: res.body };
    return { ok: true, value };
  };
}

function originOf(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    const { origin } = new URL(url);
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

/** The Op a denied call would have dispatched; reads and unknown calls carry their own shape. */
function opOf(request: GuestRpc): Op {
  switch (request.call) {
    case "store.set":
      return { op: "store.set", ns: request.ns, key: request.key, value: request.value, ...(request.ttl === undefined ? {} : { ttl: request.ttl }) };
    case "store.delete":
      return { op: "store.delete", ns: request.ns, key: request.key };
    case "net.fetch":
      return { op: "net.fetch", spec: { url: request.url } };
    default:
      return request as unknown as Op;
  }
}
