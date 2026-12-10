/**
 * The net gateway: one host-side path for every request, from app code and
 * from the guest. Every request is a `net.fetch` Op through dispatch, so it is
 * audited (`op.dispatched`) and its lifecycle is events in the one stream.
 *
 *   handle(op, env)  policy check (blocked -> failed + request.blocked)
 *                    -> queued (held requests wait here, nothing sent)
 *                    -> cache lookup in `__net` (hit | stale + background refresh)
 *                    -> dedup: join an identical in-flight GET (coalesced)
 *                    -> Flight: fetch (manual redirects, each hop re-checked),
 *                       pull the body (capped at maxBytes), write the cache, deliver.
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
import type { PolicyVerdict } from "./policy.ts";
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
  readonly submit: (spec: RequestSpec, origin: Origin, start?: boolean, options?: SubmitOptions) => Request;
}

export interface SubmitOptions {
  /**
   * Exact origins (`scheme://host[:port]`) this request may reach, on top of the
   * policy: an agent's `grants.net`. Checked on the first URL and on every redirect
   * hop; a miss fails with `blockedBy: "grant"`. Such a request never shares a
   * flight or cache entry with a request under a different grant.
   */
  readonly allowOrigins?: readonly string[];
}

/** Body progress commits at most this often (and always when a hold begins and at the end). */
const PROGRESS_MS = 50;
/** Redirect hops followed before failing. */
const MAX_REDIRECTS = 5;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

/** A policy denial found inside a flight (a redirect hop): carries the rule for `blockedBy`. */
class BlockedError extends NetError {
  readonly rule: string;
  readonly url: string;
  constructor(url: string, rule: string, message = `${url} blocked by ${rule}`) {
    super("blocked", message);
    this.rule = rule;
    this.url = url;
  }
}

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
  /** Per-request origin grants (SubmitOptions.allowOrigins). */
  const grantOf = new WeakMap<RequestController, readonly string[]>();
  /** Grants for background-refresh envelopes, keyed by envelope id until handled. */
  const refreshGrant = new Map<string, readonly string[]>();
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
    const inherited = refreshGrant.get(env.id);
    refreshGrant.delete(env.id);
    if (!req) {
      req = create(env, op.spec, true);
      if (inherited !== undefined) grantOf.set(req, inherited);
      req.start().catch(() => {});
    }
    const verdict = checkPolicy(policy, op.spec.url, req.origin, self);
    if (!verdict.ok) {
      req.fail(new NetError("blocked", `${op.spec.url} blocked by ${verdict.rule}`), { blockedBy: verdict.rule }, [
        { type: "request.blocked", data: { url: op.spec.url, rule: verdict.rule } },
      ]);
      return req.id;
    }
    const grant = grantOf.get(req);
    if (grant !== undefined && !grant.includes(verdict.url.origin)) {
      req.fail(new NetError("blocked", `${op.spec.url} blocked by grant: origin ${verdict.url.origin} is not granted`), { blockedBy: "grant" }, [
        { type: "request.blocked", data: { url: op.spec.url, rule: "grant" } },
      ]);
      return req.id;
    }
    const headers = req.origin === "guest" ? stripHeaders(op.spec.headers ?? [], guestStrip()) : (op.spec.headers ?? []);
    void pipeline(req, { ...op.spec, url: verdict.url.href, headers }, refreshing.delete(env.id));
    return req.id;
  };

  /** Defaults always apply; the policy list only adds to them. */
  const guestStrip = (): readonly string[] => [...DEFAULT_STRIP, ...(policy.stripFromGuest ?? [])];

  const pipeline = async (req: RequestController, spec: RequestSpec, refresh: boolean): Promise<void> => {
    try {
      // Queued for at least one macrotask, so `await req.start(); await req.pause()` holds before anything is sent.
      await macrotask();
      await req.released();
      if (req.closed) return;
      const method = spec.method ?? "GET";
      const cacheable = spec.cache !== undefined && options.kv !== undefined && method === "GET";
      const grant = grantOf.get(req);
      const scope = grant === undefined ? "" : `|grant:${hash([...grant].sort().join(" "))}`;
      const write: CacheWrite | null = cacheable ? { key: cacheKey(spec, req.origin) + scope, ttl: spec.cache!.ttl, swr: spec.cache!.staleWhileRevalidate ?? 0 } : null;
      if (write && !refresh) {
        const found = await cacheGet(options.kv!, write.key, write.ttl, now());
        if (req.closed) return;
        if (found.state === "fresh" || (found.state === "stale" && write.swr > 0)) {
          const { entry } = found;
          const cache = found.state === "fresh" ? "hit" : "stale";
          req.succeed({ url: entry.url, status: entry.status, headers: entry.headers, body: entry.body, cache }, { bytes: entry.bytes.byteLength }, entry.bytes);
          if (cache === "stale") backgroundRefresh(req);
          return;
        }
      }
      const outcome = write ? "miss" : "bypass";
      const dedup = spec.dedup ?? (method === "GET" || method === "HEAD");
      const key = `${req.origin}${scope}|${method} ${spec.url} ${hash(spec.body ?? "")} ${hash(JSON.stringify(spec.headers ?? []))}`;
      const existing = dedup ? flights.get(key) : undefined;
      if (existing && !refresh && existing.joinable) {
        existing.join(req, "coalesced");
        return;
      }
      const flight = new Flight(spec, write, req.origin, dedup ? key : null, grant);
      if (dedup) flights.set(key, flight);
      flight.join(req, outcome);
      await flight.run();
    } catch (error) {
      req.fail(error instanceof NetError ? error : new NetError("network", String(error)));
    }
  };

  /** A visible, dispatched request that skips the cache read and rewrites the entry. */
  const backgroundRefresh = (from: RequestController): void => {
    const env = envelope({ op: "net.fetch", spec: from.spec }, from.envelope.origin, now());
    refreshing.add(env.id);
    const grant = grantOf.get(from);
    if (grant !== undefined) refreshGrant.set(env.id, grant);
    void options.dispatch(env).catch(onError);
  };

  class Flight {
    readonly spec: RequestSpec;
    readonly write: CacheWrite | null;
    readonly origin: "host" | "guest";
    readonly key: string | null;
    readonly grant: readonly string[] | undefined;
    readonly abort = new AbortController();
    readonly waiters = new Map<RequestController, "miss" | "bypass" | "coalesced">();
    #wakeups: (() => void)[] = [];
    #detail: Partial<RequestDetail> = { phase: "queued" };
    #bytes = 0;
    #reported = 0;
    #lastReport = 0;
    #done = false;
    #sent = false;
    /** Timeout budget left (ms), counted only while the flight is not held. */
    #remaining: number | undefined;
    #timer: ReturnType<typeof setTimeout> | null = null;
    #armedAt = 0;
    #timing = false;

    constructor(spec: RequestSpec, write: CacheWrite | null, origin: "host" | "guest", key: string | null, grant: readonly string[] | undefined) {
      this.spec = spec;
      this.grant = grant;
      this.write = write;
      this.origin = origin;
      this.key = key;
      this.#remaining = spec.timeoutMs;
    }

    /** Still taking joiners: not finished and not aborted. */
    get joinable(): boolean {
      return !this.#done && !this.abort.signal.aborted;
    }

    /** Drop from the dedup map now, so the next identical request starts a fresh flight. */
    #forget(): void {
      if (this.key !== null && flights.get(this.key) === this) flights.delete(this.key);
    }

    #arm(): void {
      if (!this.#timing || this.#remaining === undefined || this.#timer !== null || this.abort.signal.aborted) return;
      this.#armedAt = performance.now();
      this.#timer = setTimeout(() => this.abort.abort(new NetError("timeout", `${this.spec.url} timed out after ${this.spec.timeoutMs} ms`)), this.#remaining);
    }

    #disarm(): void {
      if (this.#timer === null) return;
      clearTimeout(this.#timer);
      this.#timer = null;
      this.#remaining = Math.max(0, this.#remaining! - (performance.now() - this.#armedAt));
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
      if (this.waiters.size === 0 && !this.#done) {
        this.#forget();
        this.abort.abort(new NetError("aborted", "every waiter cancelled"));
      }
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
      if (!this.#allHeld()) return;
      // The timeout clock stops while every waiter is held.
      this.#disarm();
      while (this.#allHeld() && !this.abort.signal.aborted) {
        this.#progress(true);
        await new Promise<void>((resolve) => this.#wakeups.push(resolve));
      }
      this.#arm();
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
      this.#each((req) => req.patch({ bytes: this.#bytes }, [{ type: "request.progress", data: { bytes: this.#bytes, phase: "body" } }]));
    }

    async run(): Promise<void> {
      const { spec } = this;
      let release: (() => void) | null = null;
      try {
        await this.#gate();
        release = await slots.acquire(this.abort.signal);
        await this.#gate();
        this.abort.signal.throwIfAborted();
        // The timeout clock starts here: after the hold gate and the concurrency slot.
        this.#timing = true;
        this.#arm();
        this.#sent = true;
        this.#each((req, cache) => req.patch({ cache }, [{ type: "request.sent", data: { method: spec.method ?? "GET", url: spec.url } }]));
        const { res, url } = await this.#follow();
        const headers = [...res.headers].map(([k, v]) => [k, v] as const);
        const max = policy.maxBytes ?? DEFAULT_MAX_BYTES;
        const tooLarge = (): NetError => new NetError("too-large", `${url} body exceeds policy.maxBytes (${max} bytes)`);
        const declared = Number(res.headers.get("content-length") ?? NaN);
        if (declared > max) {
          this.abort.abort(tooLarge());
          void res.body?.cancel().catch(() => {});
          throw this.abort.signal.reason;
        }
        this.#detail = { phase: "headers", httpStatus: res.status, bytes: 0 };
        this.#each((req, cache) => req.patch({ phase: "headers", httpStatus: res.status }, [{ type: "request.response", data: { httpStatus: res.status, cache, bytes: 0 } }]));
        const chunks: Uint8Array[] = [];
        const reader = res.body?.getReader();
        if (reader) {
          this.#detail = { ...this.#detail, phase: "body" };
          this.#each((req) => req.patch({ phase: "body" }, [{ type: "request.progress", data: { bytes: 0, phase: "body" } }]));
          try {
            for (;;) {
              await this.#gate();
              this.abort.signal.throwIfAborted();
              const { done, value } = await reader.read();
              if (done) break;
              if (this.#bytes + value.byteLength > max) this.abort.abort(tooLarge());
              this.abort.signal.throwIfAborted();
              chunks.push(value);
              this.#bytes += value.byteLength;
              this.#progress(false);
            }
          } catch (error) {
            void reader.cancel().catch(() => {});
            throw this.abort.signal.aborted ? this.abort.signal.reason : fetchError(error, url, self);
          }
        }
        this.#done = true;
        this.#forget();
        this.#disarm();
        const bytes = concat(chunks, this.#bytes);
        const body = new TextDecoder().decode(bytes);
        if (this.write && res.ok) {
          const entry = { url, status: res.status, headers, body, bytes, storedAt: now() };
          await cachePut(options.kv!, this.write.key, entry, this.write.ttl, this.write.swr).catch(onError);
        }
        this.#each((req, cache) => {
          const data: NetResponseData = { url, status: res.status, headers, body, cache };
          req.succeed(data, { bytes: this.#bytes }, bytes);
        });
      } catch (error) {
        this.#done = true;
        this.#forget();
        const err = error instanceof NetError ? error : new NetError("network", String(error));
        if (err instanceof BlockedError) {
          this.#each((req) => req.fail(err, { blockedBy: err.rule }, [{ type: "request.blocked", data: { url: err.url, rule: err.rule } }]));
        } else {
          this.#each((req) => req.fail(err));
        }
      } finally {
        this.#timing = false;
        this.#disarm();
        release?.();
      }
    }

    /**
     * Fetch with `redirect: "manual"` and follow up to MAX_REDIRECTS hops by
     * hand, re-running the policy check and header stripping on every hop.
     */
    async #follow(): Promise<{ res: Response; url: string }> {
      const { spec } = this;
      let url = spec.url;
      let method: string = spec.method ?? "GET";
      let body = spec.body;
      let headers = spec.headers ?? [];
      const credentials: RequestCredentials = this.origin === "guest" ? "omit" : (policy.credentials ?? "omit");
      for (let hop = 0; ; hop++) {
        let res: Response;
        try {
          const init: RequestInit = { method, headers: headers.map(([k, v]): [string, string] => [k, v]), signal: this.abort.signal, redirect: "manual", credentials };
          if (body !== undefined) init.body = body;
          res = await doFetch(url, init);
        } catch (error) {
          throw this.abort.signal.aborted ? this.abort.signal.reason : fetchError(error, url, self);
        }
        if (res.type === "opaqueredirect") {
          throw new NetError(
            "blocked",
            `${url} redirected, and the browser hides the redirect target from page JavaScript (opaqueredirect), so the gateway cannot check it against the policy. Failing closed: request the final URL directly.`,
          );
        }
        const location = REDIRECT_STATUS.has(res.status) ? res.headers.get("location") : null;
        if (location === null) return { res, url };
        void res.body?.cancel().catch(() => {});
        if (hop >= MAX_REDIRECTS) throw new NetError("network", `${spec.url}: more than ${MAX_REDIRECTS} redirects`);
        let verdict: PolicyVerdict;
        try {
          verdict = checkPolicy(policy, new URL(location, url).href, this.origin, self);
        } catch {
          verdict = { ok: false, rule: `invalid-url: ${location}` };
        }
        if (!verdict.ok) throw new BlockedError(url, `redirect ${url} -> ${location}: ${verdict.rule}`);
        const next = verdict.url;
        if (new URL(url).protocol === "https:" && next.protocol === "http:") {
          throw new BlockedError(url, "downgrade", `redirect ${url} -> ${next.href} blocked by downgrade: an https request may not be redirected to http`);
        }
        if (this.grant !== undefined && !this.grant.includes(next.origin)) {
          throw new BlockedError(url, "grant", `redirect ${url} -> ${next.href} blocked by grant: origin ${next.origin} is not granted`);
        }
        if (this.origin === "guest") headers = stripHeaders(headers, guestStrip());
        if (next.origin !== new URL(url).origin) headers = stripHeaders(headers, DEFAULT_STRIP);
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
          if (method !== "HEAD") method = "GET";
          body = undefined;
          headers = stripHeaders(headers, ["content-*"]);
        }
        url = next.href;
      }
    }
  }

  const listRequests = (): readonly Request[] => state.list("request").filter((c): c is RequestController => c instanceof RequestController);

  /** Register the controller now (so the caller gets it synchronously); start dispatches its envelope. */
  const submit: Net["submit"] = (spec, origin, start = true, options) => {
    const data = clean(spec);
    const env = envelope({ op: "net.fetch", spec: data }, origin, now());
    const req = create(env, data, false);
    if (options?.allowOrigins !== undefined) grantOf.set(req, Object.freeze([...options.allowOrigins]));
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

