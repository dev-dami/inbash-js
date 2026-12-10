/**
 * Reference receiver for `runtime.cron.report`: a Web-standard handler
 * (`Request` -> `Response`) for Next route handlers, Hono, Deno, Bun, workers.
 *
 *   POST { "runs": [ReportedRun, ...] }  ->  200 { "acked": [key, ...], "rejected"?: [key, ...] }
 *
 * DoS limits, server side: authenticate first (401), a per-user token bucket
 * (429 + Retry-After), a body byte cap read as a stream (413), a row cap (413).
 * Rows are validated; malformed rows are acked as `rejected` so a client never
 * resends them forever. The store dedupes on (user, key), so a resend after a
 * lost ack is harmless. Client fields are kept as sent (the client clock is not
 * trusted); `received_at` is the server's own time.
 */
import type { OutboxRow } from "../runtime/db/types.ts";

/** One run as the client sends it. */
export type ReportedRun = Omit<OutboxRow, "tries" | "next_try_at">;

/** A stored run: what the client sent plus who sent it and when it arrived. */
export interface ReceivedRun extends ReportedRun {
  readonly user: string;
  readonly received_at: number;
}

export interface RunsStore {
  /** Store runs not seen before for (user, key); duplicates are a no-op. Resolve once durable. */
  readonly put: (runs: readonly ReceivedRun[]) => void | Promise<void>;
}

export interface RunsHandlerOptions {
  /** The user a request acts for (e.g. from a session cookie or bearer token), or null for 401. */
  readonly authenticate: (request: Request) => string | null | Promise<string | null>;
  readonly store: RunsStore;
  /** Body cap in bytes. Default 256 KiB. */
  readonly maxBodyBytes?: number;
  /** Rows per request. Default 500. */
  readonly maxRows?: number;
  /** Per-user token bucket: burst size. Default 10. */
  readonly burst?: number;
  /** Per-user token bucket: ms per refilled token. Default 5_000. */
  readonly refillMs?: number;
  readonly now?: () => number;
}

const STATUSES = new Set(["succeeded", "failed", "interrupted", "skipped"]);
const MAX_KEY = 512;
/** Buckets kept before idle (full) ones are swept. */
const MAX_BUCKETS = 10_000;

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const int = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);
const intOrNull = (v: unknown): boolean => v === null || int(v);
const str = (v: unknown, max = MAX_KEY): v is string => typeof v === "string" && v.length > 0 && v.length <= max;

/** The run, or null when a field is missing or the wrong type. */
export function parseRun(value: unknown): ReportedRun | null {
  if (typeof value !== "object" || value === null) return null;
  const r = value as Record<string, unknown>;
  if (!str(r.key) || !str(r.job_id) || (r.kind !== "run" && r.kind !== "summary")) return null;
  if (!int(r.scheduled_for) || !int(r.attempt) || r.attempt < 0 || !int(r.count) || r.count < 1 || !int(r.created_at)) return null;
  if (typeof r.status !== "string" || !STATUSES.has(r.status)) return null;
  if (!intOrNull(r.last_scheduled_for) || !intOrNull(r.exit_code) || !intOrNull(r.started_at) || !intOrNull(r.ended_at) || !intOrNull(r.duration_ms)) return null;
  return {
    key: r.key,
    kind: r.kind,
    job_id: r.job_id,
    scheduled_for: r.scheduled_for,
    last_scheduled_for: r.last_scheduled_for as number | null,
    attempt: r.attempt,
    status: r.status as ReportedRun["status"],
    exit_code: r.exit_code as number | null,
    started_at: r.started_at as number | null,
    ended_at: r.ended_at as number | null,
    duration_ms: r.duration_ms as number | null,
    count: r.count,
    created_at: r.created_at,
  };
}

/** The body as text, or null once it passes `max` bytes (read as a stream, never buffered past the cap). */
async function readCapped(request: Request, max: number): Promise<string | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

export function createRunsHandler(options: RunsHandlerOptions): (request: Request) => Promise<Response> {
  const now = options.now ?? Date.now;
  const maxBody = options.maxBodyBytes ?? 256 * 1024;
  const maxRows = options.maxRows ?? 500;
  const burst = options.burst ?? 10;
  const refillMs = options.refillMs ?? 5_000;
  const buckets = new Map<string, { tokens: number; at: number }>();

  /** Take a token for `user`; the ms until one is available when the bucket is empty. */
  const take = (user: string): number => {
    const t = now();
    const b = buckets.get(user) ?? { tokens: burst, at: t };
    b.tokens = Math.min(burst, b.tokens + (t - b.at) / refillMs);
    b.at = t;
    buckets.delete(user);
    buckets.set(user, b);
    if (buckets.size > MAX_BUCKETS) {
      // Oldest-touched first; a swept bucket only forgets debt, it never grants more than `burst`.
      for (const [k] of buckets) {
        if (buckets.size <= MAX_BUCKETS / 2) break;
        buckets.delete(k);
      }
    }
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return 0;
    }
    return Math.ceil((1 - b.tokens) * refillMs);
  };

  return async (request) => {
    if (request.method !== "POST") return json(405, { error: "method not allowed" }, { allow: "POST" });
    const user = await options.authenticate(request);
    if (user === null) return json(401, { error: "unauthenticated" });
    const wait = take(user);
    if (wait > 0) {
      const seconds = Math.ceil(wait / 1000);
      return json(429, { error: "rate limited", retryAfter: seconds }, { "retry-after": String(seconds) });
    }
    const text = await readCapped(request, maxBody);
    if (text === null) return json(413, { error: `body over ${maxBody} bytes` });
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return json(400, { error: "body is not JSON" });
    }
    const runs = (body as { runs?: unknown } | null)?.runs;
    if (!Array.isArray(runs)) return json(400, { error: "body must be { runs: [...] }" });
    if (runs.length > maxRows) return json(413, { error: `over ${maxRows} rows` });
    const at = now();
    const good: ReceivedRun[] = [];
    const rejected: string[] = [];
    for (const raw of runs) {
      const run = parseRun(raw);
      if (run) good.push({ ...run, user, received_at: at });
      else {
        const key = (raw as { key?: unknown } | null)?.key;
        if (str(key)) rejected.push(key);
      }
    }
    try {
      await options.store.put(good);
    } catch {
      return json(503, { error: "store unavailable", retryAfter: 30 }, { "retry-after": "30" });
    }
    return json(200, rejected.length > 0 ? { acked: [...good.map((r) => r.key), ...rejected], rejected } : { acked: good.map((r) => r.key) });
  };
}

/** An in-memory RunsStore (tests, demos). Real servers put rows in their database with a unique (user, key). */
export function createMemoryRunsStore(): RunsStore & { readonly runs: () => readonly ReceivedRun[] } {
  const rows = new Map<string, ReceivedRun>();
  return {
    put: (runs) => {
      for (const r of runs) {
        const id = `${r.user}\u0000${r.key}`;
        if (!rows.has(id)) rows.set(id, r);
      }
    },
    runs: () => [...rows.values()],
  };
}
