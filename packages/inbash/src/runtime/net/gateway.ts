/**
 * The net gateway: one host-side path for every request, from app code and
 * from the guest. Every request is a `net.fetch` Op through dispatch, so it is
 * audited (`op.dispatched`) and its lifecycle is events in the one stream.
 *
 *   handle(op, env)  policy check (blocked -> failed + request.blocked)
 *                    -> queued (held requests wait here, nothing sent)
 *                    -> cache lookup in `__net` (hit | stale + background refresh)
 *                    -> dedup: join an identical in-flight GET (coalesced)
 *                    -> Flight: fetch, pull the body, write the cache, deliver.
 *
 * A Flight is one upstream fetch shared by its waiters (RequestControllers).
 * It stops pulling the body while every waiter is held and aborts the fetch
 * when its last waiter cancels.
 *
 * CORS truth: this is page JavaScript; it cannot bypass CORS. A fetch
 * TypeError becomes NetError("cors" | "network") saying so.
 */
import type { ControllerId, RequestDetail, Snapshot, Listener, Unsubscribe } from "../../core/controller.ts";
import { envelope } from "../../core/ops.ts";
import type { Dispatch, OpEnvelope, OpHandlers, Origin, RequestSpec } from "../../core/ops.ts";
import type { StateWriter } from "../../core/state.ts";
import { NetError } from "../network.ts";
import type { NetController, NetPolicy, NetResponseData, Request } from "../network.ts";
import { cacheGet, cacheKey, cachePut, hash } from "./cache.ts";
import type { NetKv } from "./cache.ts";
import { DEFAULT_POLICY, DEFAULT_STRIP, checkPolicy, pageOrigin, stripHeaders } from "./policy.ts";
import { RequestController } from "./request.ts";
import type { RequestHooks } from "./request.ts";

export interface NetOptions {
  readonly state: StateWriter;
  /** The runtime funnel. Its `net.fetch` handler must be this gateway's `handle`. */
  readonly dispatch: Dispatch;
  /** Cache backend (Db kv). Without it, `cache` options are ignored (outcome `bypass`). */
  readonly kv?: NetKv;
  readonly policy?: NetPolicy;
  /** Default `globalThis.fetch`. */
  readonly fetch?: typeof globalThis.fetch;
  /** Clock for cache freshness and envelopes. Default Date.now. */
  readonly now?: () => number;
  /** Origin `self` means. Default `location.origin`; undefined in Node, where `self` matches nothing. */
  readonly selfOrigin?: string;
  /** Where background cache errors go. Default console.error. */
  readonly onError?: (error: unknown) => void;
}

export interface Net extends NetController {
  /** The `net.fetch` op handler to register with createDispatch. */
  readonly handle: OpHandlers["net.fetch"];
  /** A net.fetch op with this origin (`guest:<pid>` for guest RPC), dispatched on start (default now). */
  readonly submit: (spec: RequestSpec, origin: Origin, start?: boolean) => Request;
}

/** Body progress commits at most this often (and always when a hold begins and at the end). */
const PROGRESS_MS = 50;

interface CacheWrite {
  readonly key: string;
  readonly ttl: number;
  readonly swr: number;
}

export function createNet(options: NetOptions): Net {
  const { state } = options;
  const now = options.now ?? Date.now;
  const self = options.selfOrigin ?? pageOrigin();
  const onError = options.onError ?? ((error: unknown) => console.error(error));
  const doFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  let policy: NetPolicy = options.policy ?? DEFAULT_POLICY;
  /** Controllers made by `fetch` before dispatch, by envelope id. */
  const pending = new Map<string, RequestController>();
  /** Envelope ids whose next dispatch is a background refresh (skip the cache read). */
  const refreshing = new Set<string>();
  const flights = new Map<string, Flight>();
  const flightOf = new WeakMap<RequestController, Flight>();
  const slots = semaphore(() => policy.maxConcurrent ?? Infinity);

  const hooks: RequestHooks = {
    dispatch: (env) => options.dispatch(env),
    wake: (req) => flightOf.get(req)?.wake(),
    leave: (req) => {
      pending.delete(req.envelope.id);
      flightOf.get(req)?.leave(req);
    },
  };

  const create = (env: OpEnvelope, spec: RequestSpec, dispatched: boolean): RequestController => {
    const guest = env.origin.startsWith("guest:");
    const parentId: ControllerId | null = guest ? `process:${env.origin.slice("guest:".length)}` : null;
    const parent = parentId !== null && state.get(parentId as ControllerId<"process">) ? parentId : null;
    return new RequestController(state, hooks, { envelope: env, spec, origin: guest ? "guest" : "host", parent, dispatched });
  };

  const handle: Net["handle"] = (op, env) => {
    let req = pending.get(env.id);
    pending.delete(env.id);
    if (!req) {
      req = create(env, op.spec, true);
      req.start().catch(() => {});
    }
    const verdict = checkPolicy(policy, op.spec.url, req.origin, self);
    if (!verdict.ok) {
      req.fail(new NetError("blocked", `${op.spec.url} blocked by ${verdict.rule}`), { blockedBy: verdict.rule }, [
        { type: "request.blocked", data: { url: op.spec.url, rule: verdict.rule } },
      ]);
      return req.id;
    }
    const strip = policy.stripFromGuest ?? DEFAULT_STRIP;
    const headers = req.origin === "guest" ? stripHeaders(op.spec.headers ?? [], strip) : (op.spec.headers ?? []);
    void pipeline(req, { ...op.spec, url: verdict.url.href, headers }, refreshing.delete(env.id));
    return req.id;
  };

  const pipeline = async (req: RequestController, spec: RequestSpec, refresh: boolean): Promise<void> => {
    try {
      // Queued for at least one macrotask, so `await req.start(); await req.pause()` holds before anything is sent.
      await macrotask();
      await req.released();
      if (req.closed) return;
      const method = spec.method ?? "GET";
      const cacheable = spec.cache !== undefined && options.kv !== undefined && method === "GET";
      const write: CacheWrite | null = cacheable ? { key: cacheKey(spec, req.origin), ttl: spec.cache!.ttl, swr: spec.cache!.staleWhileRevalidate ?? 0 } : null;
      if (write && !refresh) {
        const found = await cacheGet(options.kv!, write.key, write.ttl, now());
        if (req.closed) return;
        if (found.state === "fresh" || (found.state === "stale" && write.swr > 0)) {
          const { entry } = found;
          const cache = found.state === "fresh" ? "hit" : "stale";
          req.succeed({ url: entry.url, status: entry.status, headers: entry.headers, body: entry.body, cache }, { bytes: byteLength(entry.body) });
          if (cache === "stale") backgroundRefresh(req);
          return;
        }
      }
      const outcome = write ? "miss" : "bypass";
      const dedup = spec.dedup ?? (method === "GET" || method === "HEAD");
      const key = `${req.origin}|${method} ${spec.url} ${hash(spec.body ?? "")} ${hash(JSON.stringify(spec.headers ?? []))}`;
      const existing = dedup ? flights.get(key) : undefined;
      if (existing && !refresh) {
        existing.join(req, "coalesced");
        return;
      }
      const flight = new Flight(spec, write);
      if (dedup) flights.set(key, flight);
      flight.join(req, outcome);
      await flight.run().finally(() => {
        if (flights.get(key) === flight) flights.delete(key);
      });
    } catch (error) {
      req.fail(error instanceof NetError ? error : new NetError("network", String(error)));
    }
  };

  /** A visible, dispatched request that skips the cache read and rewrites the entry. */
  const backgroundRefresh = (from: RequestController): void => {
    const env = envelope({ op: "net.fetch", spec: from.spec }, from.envelope.origin, now());
    refreshing.add(env.id);
    void options.dispatch(env).catch(onError);
  };

  class Flight {
    readonly spec: RequestSpec;
    readonly write: CacheWrite | null;
    readonly abort = new AbortController();
    readonly waiters = new Map<RequestController, "miss" | "bypass" | "coalesced">();
    #wakeups: (() => void)[] = [];
    #detail: Partial<RequestDetail> = { phase: "queued" };
    #bytes = 0;
    #reported = 0;
    #lastReport = 0;
    #done = false;
    #sent = false;

    constructor(spec: RequestSpec, write: CacheWrite | null) {
      this.spec = spec;
      this.write = write;
    }

    join(req: RequestController, cache: "miss" | "bypass" | "coalesced"): void {
      this.waiters.set(req, cache);
      flightOf.set(req, this);
      // A joiner after the send rides the sent flight; before it, `request.sent` records the outcome for everyone.
      if (this.#sent) req.patch({ ...this.#detail, cache }, [{ type: "request.sent", data: { method: this.spec.method ?? "GET", url: this.spec.url } }]);
      this.wake();
    }

    leave(req: RequestController): void {
      this.waiters.delete(req);
      if (this.waiters.size === 0 && !this.#done) this.abort.abort(new NetError("aborted", "every waiter cancelled"));
      this.wake();
    }

    wake(): void {
      const wakeups = this.#wakeups;
      this.#wakeups = [];
      for (const resolve of wakeups) resolve();
    }

    #allHeld(): boolean {
      if (this.waiters.size === 0) return false;
      for (const req of this.waiters.keys()) if (!req.held) return false;
      return true;
    }

    async #gate(): Promise<void> {
      while (this.#allHeld() && !this.abort.signal.aborted) {
        this.#progress(true);
        await new Promise<void>((resolve) => this.#wakeups.push(resolve));
      }
    }

    #each(fn: (req: RequestController, cache: "miss" | "bypass" | "coalesced") => void): void {
      for (const [req, cache] of [...this.waiters]) fn(req, cache);
    }

    #progress(force: boolean): void {
      if (this.#bytes === this.#reported) return;
      const t = performance.now();
      if (!force && t - this.#lastReport < PROGRESS_MS) return;
      this.#lastReport = t;
      this.#reported = this.#bytes;
      this.#detail = { ...this.#detail, bytes: this.#bytes };
      const httpStatus = this.#detail.httpStatus ?? 0;
      this.#each((req, cache) => req.patch({ bytes: this.#bytes }, [{ type: "request.response", data: { httpStatus, cache, bytes: this.#bytes } }]));
    }

    async run(): Promise<void> {
      const { spec } = this;
      const timer = spec.timeoutMs === undefined ? null : setTimeout(() => this.abort.abort(new NetError("timeout", `${spec.url} timed out after ${spec.timeoutMs} ms`)), spec.timeoutMs);
      let release: (() => void) | null = null;
      try {
        await this.#gate();
        release = await slots.acquire(this.abort.signal);
        await this.#gate();
        this.abort.signal.throwIfAborted();
        const method = spec.method ?? "GET";
        this.#sent = true;
        this.#each((req, cache) => req.patch({ cache }, [{ type: "request.sent", data: { method, url: spec.url } }]));
        let res: Response;
        try {
          const init: RequestInit = { method, headers: spec.headers?.map(([k, v]): [string, string] => [k, v]) ?? [], signal: this.abort.signal };
          if (spec.body !== undefined) init.body = spec.body;
          res = await doFetch(spec.url, init);
        } catch (error) {
          throw this.abort.signal.aborted ? this.abort.signal.reason : fetchError(error, spec.url, self);
        }
        const headers = [...res.headers].map(([k, v]) => [k, v] as const);
        this.#detail = { phase: "headers", httpStatus: res.status, bytes: 0 };
        this.#each((req, cache) => req.patch({ phase: "headers", httpStatus: res.status }, [{ type: "request.response", data: { httpStatus: res.status, cache, bytes: 0 } }]));
        const chunks: Uint8Array[] = [];
        const reader = res.body?.getReader();
        if (reader) {
          this.#detail = { ...this.#detail, phase: "body" };
          this.#each((req) => req.patch({ phase: "body" }, [{ type: "request.response", data: { httpStatus: res.status, cache: this.waiters.get(req)!, bytes: 0 } }]));
          try {
            for (;;) {
              await this.#gate();
              this.abort.signal.throwIfAborted();
              const { done, value } = await reader.read();
              if (done) break;
              chunks.push(value);
              this.#bytes += value.byteLength;
              this.#progress(false);
            }
          } catch (error) {
            void reader.cancel().catch(() => {});
            throw this.abort.signal.aborted ? this.abort.signal.reason : fetchError(error, spec.url, self);
          }
        }
        this.#done = true;
        const body = new TextDecoder().decode(concat(chunks, this.#bytes));
        if (this.write && res.ok) {
          const entry = { url: spec.url, status: res.status, headers, body, storedAt: now() };
          await cachePut(options.kv!, this.write.key, entry, this.write.ttl, this.write.swr).catch(onError);
        }
        this.#each((req, cache) => {
          const data: NetResponseData = { url: spec.url, status: res.status, headers, body, cache };
          req.succeed(data, { bytes: this.#bytes });
        });
      } catch (error) {
        this.#done = true;
        const err = error instanceof NetError ? error : new NetError("network", String(error));
        this.#each((req) => req.fail(err));
      } finally {
        if (timer !== null) clearTimeout(timer);
        release?.();
      }
    }
  }

  const listRequests = (): readonly Request[] => state.list("request").filter((c): c is RequestController => c instanceof RequestController);

  /** Register the controller now (so the caller gets it synchronously); start dispatches its envelope. */
  const submit: Net["submit"] = (spec, origin, start = true) => {
    const data = clean(spec);
    const env = envelope({ op: "net.fetch", spec: data }, origin, now());
    const req = create(env, data, false);
    pending.set(env.id, req);
    if (start) req.start().catch(() => {});
    return req;
  };

  const fetch: Net["fetch"] = (input, init) => {
    const { start, ...rest } = init ?? {};
    return submit(typeof input === "string" ? { ...rest, url: input } : { ...input, ...rest }, "local", start !== false);
  };

  return {
    handle,
    submit,
    fetch,
    policy: () => policy,
    setPolicy: (next) => {
      policy = next;
    },
    list: listRequests,
    observe: (listener: Listener<readonly Snapshot<"request">[]>): Unsubscribe => {
      let last: readonly Snapshot<"request">[] = [];
      return state.subscribe(() => {
        const next = listRequests().map((r) => r.inspect());
        if (next.length === last.length && next.every((s, i) => s === last[i])) return;
        last = next;
        listener(next);
      });
    },
  };
}

/** Drop undefined fields so the spec is plain JSON data. */
function clean(spec: RequestSpec): RequestSpec {
  return Object.fromEntries(Object.entries(spec).filter(([, v]) => v !== undefined)) as unknown as RequestSpec;
}

function fetchError(error: unknown, url: string, self: string | undefined): NetError {
  const cause = error instanceof Error ? `${error.name}: ${error.message}${error.cause instanceof Error ? ` (${error.cause.message})` : ""}` : String(error);
  const inBrowser = typeof document !== "undefined";
  let crossOrigin = true;
  try {
    crossOrigin = self === undefined || new URL(url).origin !== self;
  } catch {}
  const code = inBrowser && crossOrigin && error instanceof TypeError ? "cors" : "network";
  return new NetError(
    code,
    `fetch ${url} failed: ${cause}. The net gateway is page JavaScript and cannot bypass CORS: a fetch TypeError means the server did not allow this origin (CORS) or the network failed, and the browser does not say which.`,
  );
}

function concat(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function macrotask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** FIFO slots; the limit is read at each acquire so setPolicy applies to later requests. */
function semaphore(limit: () => number): { readonly acquire: (signal: AbortSignal) => Promise<() => void> } {
  let used = 0;
  const queue: (() => void)[] = [];
  const next = (): void => {
    while (used < limit() && queue.length > 0) queue.shift()!();
  };
  return {
    acquire: (signal) =>
      new Promise((resolve, reject) => {
        let taken = false;
        const take = (): void => {
          signal.removeEventListener("abort", onAbort);
          taken = true;
          used++;
          let freed = false;
          resolve(() => {
            if (freed) return;
            freed = true;
            used--;
            next();
          });
        };
        const onAbort = (): void => {
          if (taken) return;
          const i = queue.indexOf(take);
          if (i >= 0) queue.splice(i, 1);
          reject(signal.reason);
        };
        if (signal.aborted) return reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        queue.push(take);
        next();
      }),
  };
}

