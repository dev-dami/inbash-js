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
 *    Each run has a token bucket (default 20/s, burst 40; `grants.rate` sets the rate),
 *    and all agent runs share a global ceiling (default 200/s, burst 400;
 *    `rate.globalPerSecond` / `rate.globalBurst`). Every agent call spends a run token
 *    first, denied calls included; the global token is spent only after the run's token
 *    is granted, so one run being throttled never drains the ceiling for the others.
 *    A net.fetch carries `grants.net` to the gateway as `allowOrigins`, which checks it
 *    on the first URL and on every redirect hop (`blockedBy: "grant"`).
 * A denial answers `{ ok: false, code: "denied" | "rate-limited", message }` (the CLI
 * prints `inbash: <code>: <message>` and exits 1) and commits `op.rejected` on `source`
 * with origin `guest:<processId>` and the caller's trust and grants on the envelope.
 * op.rejected is coalesced per run per second: the first denial in a window commits at
 * once with `count: 1`; later ones in that window are counted and committed as one
 * event (the last denial, `count: n`) when the window closes.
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
  /** Ceiling shared by all agent runs: tokens per second. */
  readonly globalPerSecond: number;
  /** Ceiling shared by all agent runs: bucket size. */
  readonly globalBurst: number;
}

export const DEFAULT_GUEST_RATE: GuestRpcRate = Object.freeze({ perSecond: 20, burst: 40, globalPerSecond: 200, globalBurst: 400 });

/** op.rejected coalescing window per run. */
const REJECT_WINDOW_MS = 1_000;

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
  /** Runs a coalesced op.rejected flush after the window. Default an unref'd setTimeout. */
  readonly schedule?: (fn: () => void, ms: number) => void;
}

const defaultSchedule = (fn: () => void, ms: number): void => {
  const timer = setTimeout(fn, ms) as { unref?: () => void };
  timer.unref?.();
};

/** A run's open op.rejected window: denials after the first are only counted. */
interface RejectWindow {
  readonly at: number;
  suppressed: number;
  last: RejectedData | null;
}

interface RejectedData {
  readonly envelope: OpEnvelope;
  readonly error: { readonly name: string; readonly code: string; readonly message: string };
  readonly count: number;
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

export function createGuestRpc({ store, net, state, source, rate, now = Date.now, schedule = defaultSchedule }: GuestRpcDeps): ExecRpcRouter {
  const base = {
    perSecond: rate?.perSecond ?? DEFAULT_GUEST_RATE.perSecond,
    burst: rate?.burst ?? DEFAULT_GUEST_RATE.burst,
  };
  const ceiling = {
    perSecond: rate?.globalPerSecond ?? DEFAULT_GUEST_RATE.globalPerSecond,
    burst: rate?.globalBurst ?? DEFAULT_GUEST_RATE.globalBurst,
  };
  const buckets = new Map<string, Bucket>();
  const global: Bucket = { tokens: ceiling.burst, at: now() };
  const windows = new Map<string, RejectWindow>();

  const limitOf = (caller: RpcCaller): { perSecond: number; burst: number } =>
    caller.grants.rate === undefined ? base : { perSecond: caller.grants.rate, burst: Math.max(1, Math.ceil(caller.grants.rate * 2)) };

  const takeGlobal = (): boolean => {
    const t = now();
    global.tokens = Math.min(ceiling.burst, global.tokens + ((t - global.at) / 1000) * ceiling.perSecond);
    global.at = t;
    if (global.tokens < 1) return false;
    global.tokens -= 1;
    return true;
  };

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

  /** Every agent call spends a run token and a global token first, denied or not. */
  const check = (request: GuestRpc, caller: RpcCaller): Denied | null => {
    if (!take(caller)) return new Denied("rate-limited", `guest RPC rate limit exceeded (${limitOf(caller).perSecond}/s)`);
    if (!takeGlobal()) return new Denied("rate-limited", `guest RPC global rate limit exceeded (${ceiling.perSecond}/s across all agent runs)`);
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
    return null;
  };

  const reject = (request: GuestRpc, caller: RpcCaller, denied: Denied): GuestRpcResult => {
    const env: OpEnvelope = {
      ...envelope(opOf(request), `guest:${caller.processId ?? "unknown"}`, now()),
      trust: caller.trust,
      grants: caller.grants,
    };
    const error = { name: "GuestRpcError", code: denied.code, message: denied.message };
    const key = caller.processId ?? "unknown";
    const t = now();
    const open = windows.get(key);
    if (open !== undefined && t - open.at < REJECT_WINDOW_MS) {
      open.suppressed += 1;
      open.last = { envelope: env, error, count: open.suppressed };
    } else {
      if (open !== undefined) flushWindow(open);
      if (windows.size >= MAX_BUCKETS) pruneWindows(t);
      const fresh: RejectWindow = { at: t, suppressed: 0, last: null };
      windows.set(key, fresh);
      commitRejected({ envelope: env, error, count: 1 });
      schedule(() => {
        if (windows.get(key) === fresh) {
          windows.delete(key);
          flushWindow(fresh);
        }
      }, REJECT_WINDOW_MS);
    }
    return { ok: false, code: denied.code, message: denied.message };
  };

  const commitRejected = (data: RejectedData): void => {
    state.commit(source, {}, [{ type: "op.rejected", data }]);
  };

  /** Commit a window's suppressed denials as one event, once. */
  const flushWindow = (w: RejectWindow): void => {
    const last = w.last;
    w.last = null;
    if (last !== null) commitRejected(last);
  };

  const pruneWindows = (t: number): void => {
    for (const [key, w] of windows) {
      if (t - w.at >= REJECT_WINDOW_MS) {
        windows.delete(key);
        flushWindow(w);
      }
    }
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
    const origin = `guest:${processId ?? "unknown"}` as const;
    const res = await (caller.trust === "agent" ? net.submit(spec, origin, true, { allowOrigins: caller.grants.net ?? [] }) : net.submit(spec, origin));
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
      // The value may be a secret: a denial keeps only its serialized size.
      return { op: "store.set", ns: request.ns, key: request.key, size: JSON.stringify(request.value ?? null).length, ...(request.ttl === undefined ? {} : { ttl: request.ttl }) } as unknown as Op;
    case "store.delete":
      return { op: "store.delete", ns: request.ns, key: request.key };
    case "net.fetch":
      return { op: "net.fetch", spec: { url: request.url } };
    default:
      return request as unknown as Op;
  }
}
