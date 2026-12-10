/**
 * `runtime.cron.report(options | null)`: send confirmed runs to a server through
 * the durable outbox (db table `outbox`, written in the same transaction as the
 * run's settle).
 *
 *   POST options.url   { "runs": [OutboxRow minus tries/next_try_at, ...] }
 *   200                { "acked": ["<key>", ...], "retryAfter"?: seconds }
 *
 * Only acked keys are deleted, so a lost ack resends the same keys (the server
 * dedupes on them). Transport is the runtime's net gateway, so its policy,
 * credentials and redirect rules apply (the url's host must be in `allow`).
 *
 * DoS limits, client side:
 *  - one flush in flight per tab, and only the leader tab flushes;
 *  - a token bucket: at most one send per `minIntervalMs`;
 *  - full-jitter exponential backoff per failed send (base 5 s, cap 15 min);
 *  - Retry-After (header, or `retryAfter` in the body) on 429/503 is honoured and
 *    persisted on the rows (`next_try_at`), so a reload cannot skip it;
 *  - the first send after open or `online` waits a random 0..jitterMs, so many
 *    clients reconnecting at once spread out;
 *  - the queue is bounded (`outboxCompact`): above maxQueue succeeded runs fold into
 *    one summary row per job; above 2 x maxQueue the oldest rows are dropped.
 */
import type { PendingEvent } from "../../core/state.ts";
import type { RequestSpec } from "../../core/ops.ts";
import type { NetResponse } from "../network.ts";
import type { Db, OutboxRow } from "../db/types.ts";

export interface ReportOptions {
  /** Where batches are POSTed. Must pass the net policy. */
  readonly url: string;
  /** Rows per request. Default 50. */
  readonly batchSize?: number;
  /** Request body budget in bytes (rows' JSON). Default 64 KiB. */
  readonly maxBytes?: number;
  /** Outbox rows kept before compaction. Default 1000; failures are dropped only past 2x. */
  readonly maxQueue?: number;
  /** Token bucket: at most one send per this many ms. Default 5000. */
  readonly minIntervalMs?: number;
  /** Extra request headers (e.g. a session token). */
  readonly headers?: Readonly<Record<string, string>>;
  /** The first send after open or `online` waits a random 0..jitterMs. Default 30_000. */
  readonly jitterMs?: number;
}

/** What the reporter needs from the net gateway (`runtime.net` satisfies it). */
export interface ReportNet {
  readonly fetch: (spec: RequestSpec) => PromiseLike<NetResponse>;
}

/** `window` (or any target firing `online`). */
export interface OnlineTarget {
  readonly addEventListener: (type: "online", listener: () => void) => void;
  readonly removeEventListener: (type: "online", listener: () => void) => void;
}

export interface ReporterDeps {
  readonly db: Pick<Db, "outboxBatch" | "outboxAck" | "outboxDefer" | "outboxCompact" | "outboxStats">;
  readonly net: ReportNet | undefined;
  readonly now: () => number;
  /** [0, 1). Default Math.random. */
  readonly random: () => number;
  readonly emit: (events: readonly PendingEvent[]) => void;
  readonly onError: (error: unknown) => void;
  readonly target: OnlineTarget | undefined;
}

export type KickReason = "open" | "online" | "settle" | "net";

export interface Reporter {
  readonly configure: (options: ReportOptions | null) => void;
  /** Reporting is on: settles write outbox rows. */
  readonly enabled: () => boolean;
  /** Rows may be sendable: schedule a flush (jittered, never before the bucket or a backoff allows). */
  readonly kick: (reason: KickReason) => void;
  /** Flush now (respecting the bucket and backoff); resolves when this flush is done. */
  readonly flush: () => Promise<void>;
  /** This tab became the scheduler: flushing may start. */
  readonly start: () => void;
  /** Stop flushing (leader lost, closed). Options stay. */
  readonly stop: () => void;
}

export const REPORT_BASE_MS: number = 5_000;
export const REPORT_CAP_MS: number = 15 * 60_000;
/** Longest Retry-After honoured; a larger value is clamped. */
const MAX_RETRY_AFTER_MS = 60 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;

type Resolved = Required<Omit<ReportOptions, "headers">> & { readonly headers: readonly (readonly [string, string])[] };

function resolve(options: ReportOptions): Resolved {
  if (typeof options.url !== "string" || options.url === "") throw new TypeError("cron.report: url must be a non-empty string");
  const int = (name: keyof ReportOptions, value: number | undefined, fallback: number, min: number): number => {
    const v = value ?? fallback;
    if (!Number.isSafeInteger(v) || v < min) throw new TypeError(`cron.report: ${name} must be an integer >= ${min}`);
    return v;
  };
  return {
    url: options.url,
    batchSize: int("batchSize", options.batchSize, 50, 1),
    maxBytes: int("maxBytes", options.maxBytes, 64 * 1024, 1),
    maxQueue: int("maxQueue", options.maxQueue, 1000, 1),
    minIntervalMs: int("minIntervalMs", options.minIntervalMs, 5_000, 0),
    jitterMs: int("jitterMs", options.jitterMs, 30_000, 0),
    headers: Object.entries(options.headers ?? {}),
  };
}

/** Retry-After as ms from `now`: delta-seconds or an HTTP date. Undefined when absent or unparsable. */
export function parseRetryAfter(value: string | undefined, now: number): number | undefined {
  if (value === undefined) return undefined;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

function wire(row: OutboxRow): Omit<OutboxRow, "tries" | "next_try_at"> {
  const { tries: _tries, next_try_at: _next, ...rest } = row;
  return rest;
}

export function createReporter(deps: ReporterDeps): Reporter {
  let options: Resolved | null = null;
  let active = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerAt = Infinity;
  let inFlight: Promise<void> | null = null;
  let again = false;
  /** Consecutive failed sends (backoff exponent). */
  let failures = 0;
  /** Backoff after a failed send; `online` clears it when the failure was the network. */
  let backoffUntil = 0;
  /** A server deadline (Retry-After); nothing clears it early. */
  let serverUntil = 0;
  let lastSendAt = -Infinity;
  let networkDown = false;

  const earliest = (): number => Math.max(backoffUntil, serverUntil, options ? lastSendAt + options.minIntervalMs : 0);

  const emit = (events: readonly PendingEvent[]): void => {
    try {
      deps.emit(events);
    } catch (error) {
      deps.onError(error);
    }
  };

  const clearTimer = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    timerAt = Infinity;
  };

  /** Arm the single timer for `at`, unless it is already armed earlier. */
  const schedule = (at: number): void => {
    if (!options || !active) return;
    if (timer !== null && timerAt <= at) return;
    clearTimer();
    timerAt = at;
    timer = setTimeout(() => {
      timer = null;
      timerAt = Infinity;
      void flush();
    }, Math.max(0, at - deps.now()));
  };

  const onOnline = (): void => kick("online");
  let listening = false;
  const listen = (on: boolean): void => {
    if (!deps.target || on === listening) return;
    listening = on;
    if (on) deps.target.addEventListener("online", onOnline);
    else deps.target.removeEventListener("online", onOnline);
  };

  function kick(reason: KickReason): void {
    if (!options || !active) return;
    // Any 2xx kicks "net"; it only matters after a send failed for want of a network.
    if (reason === "net" && (!networkDown || inFlight !== null)) return;
    if ((reason === "online" || reason === "net") && networkDown) {
      failures = 0;
      backoffUntil = 0;
      networkDown = false;
    }
    const spread = reason === "settle" ? options.minIntervalMs : reason === "net" ? 0 : options.jitterMs;
    schedule(Math.max(deps.now() + Math.floor(deps.random() * spread), earliest()));
  }

  /** A failed send: full-jitter backoff, rows deferred when the server answered. */
  const fail = async (keys: readonly string[], status: number, retryAfterMs: number | undefined): Promise<void> => {
    const t = deps.now();
    if (retryAfterMs !== undefined) serverUntil = t + Math.min(retryAfterMs, MAX_RETRY_AFTER_MS);
    else {
      const ceiling = Math.min(REPORT_CAP_MS, REPORT_BASE_MS * 2 ** failures);
      backoffUntil = t + Math.floor(deps.random() * ceiling);
    }
    failures++;
    networkDown = status === 0;
    const retryAt = earliest();
    // Persist the deadline only when a server answered: a reload must not skip its Retry-After,
    // while a network failure is retried on open/online without waiting for stale deadlines.
    if (status !== 0) await deps.db.outboxDefer(keys, retryAt);
    emit([{ type: "job.report-failed", data: { status, retryAt } }]);
    schedule(retryAt);
  };

  const send = async (opts: Resolved, batch: readonly OutboxRow[]): Promise<boolean> => {
    const keys = batch.map((r) => r.key);
    lastSendAt = deps.now();
    if (!deps.net) {
      await fail(keys, 0, undefined);
      return false;
    }
    let res: NetResponse;
    try {
      res = await deps.net.fetch({
        url: opts.url,
        method: "POST",
        headers: [["content-type", "application/json"], ...opts.headers],
        body: JSON.stringify({ runs: batch.map(wire) }),
        dedup: false,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
    } catch {
      await fail(keys, 0, undefined);
      return false;
    }
    const header = res.headers.find(([name]) => name.toLowerCase() === "retry-after")?.[1];
    let body: { readonly acked?: unknown; readonly retryAfter?: unknown } = {};
    try {
      body = res.json();
    } catch {
      // A non-JSON body acks nothing.
    }
    const bodyRetry = typeof body.retryAfter === "number" && Number.isFinite(body.retryAfter) && body.retryAfter >= 0 ? body.retryAfter * 1000 : undefined;
    if (res.status === 429 || res.status === 503) {
      await fail(keys, res.status, parseRetryAfter(header, deps.now()) ?? bodyRetry);
      return false;
    }
    if (res.status < 200 || res.status > 299) {
      await fail(keys, res.status, undefined);
      return false;
    }
    const sent = new Set(keys);
    const acked = Array.isArray(body.acked) ? [...new Set(body.acked.filter((k): k is string => typeof k === "string" && sent.has(k)))] : [];
    if (acked.length === 0) {
      // 2xx that acks nothing would loop: back off like a failure.
      await fail(keys, res.status, bodyRetry);
      return false;
    }
    await deps.db.outboxAck(acked);
    failures = 0;
    backoffUntil = 0;
    networkDown = false;
    if (bodyRetry !== undefined) serverUntil = deps.now() + Math.min(bodyRetry, MAX_RETRY_AFTER_MS);
    emit([{ type: "job.reported", data: { count: acked.length } }]);
    return true;
  };

  const drain = async (): Promise<void> => {
    for (;;) {
      const opts = options;
      if (!opts || !active) return;
      const t = deps.now();
      const allowed = earliest();
      if (t < allowed) {
        schedule(allowed);
        return;
      }
      const { dropped } = await deps.db.outboxCompact(opts.maxQueue);
      if (dropped > 0) emit([{ type: "job.report-dropped", data: { count: dropped } }]);
      const batch = await deps.db.outboxBatch(opts.batchSize, opts.maxBytes, t);
      if (batch.length === 0) {
        const { nextTryAt } = await deps.db.outboxStats();
        if (nextTryAt !== null) schedule(Math.max(nextTryAt, earliest()));
        return;
      }
      if (!(await send(opts, batch))) return;
    }
  };

  function flush(): Promise<void> {
    if (inFlight) {
      again = true;
      return inFlight;
    }
    const run = drain()
      .catch((error: unknown) => deps.onError(error))
      .finally(() => {
        inFlight = null;
        if (again) {
          again = false;
          if (options && active) schedule(earliest());
        }
      });
    inFlight = run;
    return run;
  }

  return {
    configure: (next) => {
      options = next === null ? null : resolve(next);
      if (options === null) {
        clearTimer();
        listen(false);
        return;
      }
      if (active) {
        listen(true);
        kick("open");
      }
    },
    enabled: () => options !== null,
    kick,
    flush,
    start: () => {
      active = true;
      if (options) {
        listen(true);
        kick("open");
      }
    },
    stop: () => {
      active = false;
      clearTimer();
      listen(false);
    },
  };
}
