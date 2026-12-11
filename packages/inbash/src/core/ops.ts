/**
 * Ops are runtime instructions as data. Every public method is sugar over
 * `runtime.dispatch(op)`. That single funnel is what makes the runtime
 * auditable (`op.dispatched` events), replayable (re-dispatch envelopes),
 * schedulable (a cron job stores a Command, i.e. the payload of an exec Op)
 * and multi-tab (followers post envelopes to the leader).
 *
 * Words: a *Command* is what a guest process runs. An *Op* is what the
 * runtime is asked to do (exec a Command, set a key, pause a controller...).
 */
import { CommandError, isCommand } from "./command.ts";
import type { Command } from "./command.ts";
import { TRANSITIONS, serializeError } from "./controller.ts";
import type { CatchUp, ControllerId, Verb } from "./controller.ts";
import type { StateWriter } from "./state.ts";

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

/**
 * Who a guest process runs as (ARCHITECTURE.md §11).
 * `agent` (the exec and cron default): a uid from the pool, restricted policy, per-process grants.
 * `app`: root, trusted app code (`apk add`, setup scripts), today's unrestricted policy.
 */
export type Trust = "agent" | "app";

/** The trust exec() and cron fires get when the spec names none. */
export const DEFAULT_TRUST: Trust = "agent";

/**
 * Per-process allowances for `agent` processes (§11). Absent field = nothing granted.
 * `store` lists namespaces (read and write). `net` lists origins (`https://host[:port]`),
 * intersected with the guest allowlist. Ignored for `app` processes.
 */
export interface Grants {
  readonly store?: readonly string[];
  readonly net?: readonly string[];
  /** Requests per second across all guest RPCs of this process. Default set by the runtime's policy. */
  readonly rate?: number;
}

export interface ExecSpec {
  readonly command: Command;
  /** Kill (TERM then KILL) after this many ms. Default none. */
  readonly timeoutMs?: number;
  /** Agent trust only: fail with code `pool_exhausted` after waiting this long for a free pool uid. Default 60000. */
  readonly queueTimeoutMs?: number;
  /** Default true: non-zero exit makes the process `failed` and the thenable reject with ExecError. */
  readonly reject?: boolean;
  /** Per-stream capture cap for the ExecResult. Default 1 MiB; events are not capped. */
  readonly maxBuffer?: number;
  /** Grace between TERM and KILL on cancel. Default 2000. */
  readonly graceMs?: number;
  readonly label?: string;
  /** Parent controller, e.g. the `job:<id>` whose fire this run is. Cancel cascades from it. */
  readonly parent?: ControllerId;
  /** §11: default "agent" (pool uid, restricted). `{ trust: "app" }` runs as root. */
  readonly trust?: Trust;
  /** §11: what an agent process may reach through the guest CLI. Default nothing. */
  readonly grants?: Grants;
}

export interface JobSpec {
  /** Stable, caller-chosen: `[a-z0-9][a-z0-9-]{0,63}`. Registering an existing id upserts. */
  readonly id: string;
  /** 5-field cron, UTC unless `tz`. Also `@every 30s` (min 10s) for while-open refresh loops. */
  readonly schedule: string;
  readonly command: Command;
  readonly tz?: string;
  /** Default false. See CatchUp. */
  readonly catchUp?: CatchUp;
  /** Retries per fire after failure or interruption. Default 2. */
  readonly maxRetries?: number;
  /** Retry delay base, doubled per attempt. Default 30_000. */
  readonly backoffMs?: number;
  /** Per-run timeout. Default 10 min. */
  readonly timeoutMs?: number;
  /** §11: trust for each fire's process, default "agent". */
  readonly trust?: Trust;
  /** §11: grants for each fire's process. Default nothing. */
  readonly grants?: Grants;
}

export interface RequestSpec {
  readonly url: string;
  readonly method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Ordered pairs, not a Headers object, so the spec stays data. */
  readonly headers?: readonly (readonly [string, string])[];
  /** UTF-8 body. Binary bodies are out of scope for v1. */
  readonly body?: string;
  /** Cache in store namespace `__net` for `ttl` seconds. Keyed by `key` or method+url+body hash. */
  readonly cache?: { readonly ttl: number; readonly key?: string; readonly staleWhileRevalidate?: number };
  /** Coalesce identical in-flight requests. Default true for GET/HEAD, false otherwise. */
  readonly dedup?: boolean;
  readonly timeoutMs?: number;
}

export type Op =
  | { readonly op: "exec"; readonly spec: ExecSpec }
  /** `start: false` registers (or updates) the job `idle`, unarmed. Default true. */
  | { readonly op: "cron.register"; readonly spec: JobSpec; readonly start?: boolean }
  | { readonly op: "cron.run"; readonly id: string }
  | { readonly op: "store.set"; readonly ns: string; readonly key: string; readonly value: Json; readonly ttl?: number; readonly ifRev?: number }
  | { readonly op: "store.delete"; readonly ns: string; readonly key: string }
  | { readonly op: "store.clear"; readonly ns: string }
  | { readonly op: "net.fetch"; readonly spec: RequestSpec }
  | { readonly op: "control"; readonly verb: Verb; readonly target: ControllerId; readonly reason?: string };

export type OpName = Op["op"];

/**
 * Who asked. `guest:<processId>` for calls from the in-guest `inbash` CLI,
 * `cron:<jobId>` for scheduled fires, `tab:<tabId>` for follower tabs,
 * `replay:<seq>` when re-dispatching history.
 */
export type Origin = "local" | `tab:${string}` | `guest:${string}` | `cron:${string}` | `replay:${number}`;

export interface OpEnvelope {
  /** Schema version for stored envelopes. */
  readonly v: 1;
  /** Unique per dispatch (crypto.randomUUID). Idempotency key across tabs. */
  readonly id: string;
  readonly at: number;
  readonly origin: Origin;
  readonly op: Op;
  /**
   * §11: trust of the caller, looked up by the host (spawn table for `guest:<id>`, never
   * from the frame). Optional: guest RPC policy is enforced before dispatch
   * (runtime/assemble/guest-rpc.ts), so handlers do not depend on it.
   */
  readonly trust?: Trust;
  /** §11: the calling process's grants, copied from its spawn entry. */
  readonly grants?: Grants;
}

/** What dispatch resolves with: the controller the op created or touched. */
export interface OpResult {
  readonly envelope: OpEnvelope;
  readonly target: ControllerId | null;
}

/** One handler per op name. Returns the controller the op created or touched, or null. */
export type OpHandlers = {
  readonly [N in OpName]: (
    op: Extract<Op, { readonly op: N }>,
    envelope: OpEnvelope,
  ) => ControllerId | null | Promise<ControllerId | null>;
};

/** Dispatches an envelope; the same envelope id is handled once and returns the first result. */
export type Dispatch = (envelope: OpEnvelope) => Promise<OpResult>;

/** Type guard for untrusted JSON (BroadcastChannel messages, stored envelopes, guest RPC). */
export function isOp(value: unknown): value is Op {
  return opProblem(value) === null;
}

/** Type guard for a whole envelope, including its op. */
export function isEnvelope(value: unknown): value is OpEnvelope {
  return envelopeProblem(value) === null;
}

/** Wrap an op for dispatch. Plain JSON: it survives `JSON.parse(JSON.stringify(env))` unchanged. */
export function envelope(op: Op, origin: Origin = "local", at: number = Date.now()): OpEnvelope {
  return { v: 1, id: crypto.randomUUID(), at, origin, op };
}

/** How many settled envelope ids dispatch remembers for dedup: the last 1000; an older id replays. */
const DEDUP_KEEP = 1_000;

/**
 * The funnel. For each envelope:
 *  - already seen id: returns the first dispatch's promise (no new event, handler not rerun);
 *  - malformed envelope or op: commits `op.rejected` and rejects with CommandError("bad-shape");
 *  - otherwise commits `op.dispatched`, then runs the handler; a handler failure commits
 *    `op.rejected` and rejects with the handler's own error.
 * Events are committed on `source`, which must be a registered controller (the machine).
 */
export function createDispatch(state: StateWriter, source: ControllerId, handlers: OpHandlers): Dispatch {
  const seen = new Map<string, Promise<OpResult>>();

  const reject = (env: OpEnvelope, error: unknown): never => {
    state.commit(source, {}, [{ type: "op.rejected", data: { envelope: env, error: serializeError(error) } }]);
    throw error;
  };

  const run = async (env: OpEnvelope): Promise<OpResult> => {
    const bad = envelopeProblem(env);
    if (bad !== null) return reject(env, new CommandError("bad-shape", bad));
    state.commit(source, {}, [{ type: "op.dispatched", data: { envelope: env } }]);
    const handler = handlers[env.op.op] as (op: Op, envelope: OpEnvelope) => ControllerId | null | Promise<ControllerId | null>;
    try {
      return { envelope: env, target: await handler(env.op, env) };
    } catch (error) {
      return reject(env, error);
    }
  };

  return (env) => {
    const id = typeof env?.id === "string" ? env.id : null;
    const known = id === null ? undefined : seen.get(id);
    if (known) return known;
    const result = run(env);
    if (id !== null) {
      seen.set(id, result);
      if (seen.size > DEDUP_KEEP) seen.delete(seen.keys().next().value as string);
    }
    return result;
  };
}

// ---------------------------------------------------------------------------
// Validation. Each check returns null when valid, else a message.

type Rec = Readonly<Record<string, unknown>>;
type Check = (value: unknown) => boolean;

const ORIGIN = /^(local|tab:.+|guest:.+|cron:.+|replay:\d+)$/;
const TARGET = /^(machine|process|job|store|request):.+$/;
const JOB_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const VERBS = new Set(Object.keys(TRANSITIONS));

const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const str: Check = (v) => typeof v === "string";
const bool: Check = (v) => typeof v === "boolean";
const ms: Check = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
const int: Check = (v) => Number.isInteger(v) && (v as number) >= 0;

/** Checks required (`!`-less) and optional (`?` suffix) fields, and rejects unknown keys. */
function fields(value: unknown, what: string, spec: Readonly<Record<string, Check>>): string | null {
  if (!isRec(value)) return `${what} must be an object`;
  const known = new Map(Object.entries(spec).map(([k, check]) => [k.replace(/\?$/, ""), { check, optional: k.endsWith("?") }]));
  for (const key of Object.keys(value)) if (!known.has(key)) return `unknown ${what} key ${key}`;
  for (const [key, { check, optional }] of known) {
    const v = value[key];
    if (v === undefined ? !optional : !check(v)) return `bad ${what} ${key}`;
  }
  return null;
}

function isJson(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((v) => isJson(v, depth + 1));
  if (!isRec(value) || Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
  return Object.values(value).every((v) => isJson(v, depth + 1));
}

const target: Check = (v) => str(v) && TARGET.test(v as string);
const headers: Check = (v) => Array.isArray(v) && v.every((h) => Array.isArray(h) && h.length === 2 && str(h[0]) && str(h[1]));
const catchUp: Check = (v) => bool(v) || fields(v, "catchUp", { max: int }) === null;
const cache: Check = (v) => fields(v, "cache", { ttl: ms, "key?": str, "staleWhileRevalidate?": ms }) === null;
const trust: Check = (v) => v === "agent" || v === "app";
/** An http(s) origin exactly as `new URL(x).origin` prints it. */
const isOrigin: Check = (v) => {
  if (!str(v)) return false;
  try {
    const url = new URL(v as string);
    return (url.protocol === "https:" || url.protocol === "http:") && url.origin === v;
  } catch {
    return false;
  }
};
const listOf = (check: Check): Check => (v) => Array.isArray(v) && v.every(check);
const nonEmpty: Check = (v) => str(v) && (v as string) !== "";
const positive: Check = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;

/** Store namespaces starting with `__` are reserved for the runtime (the `__net` cache, the outbox) and never grantable. */
const grantableNs: Check = (v) => nonEmpty(v) && !(v as string).startsWith("__");

/** Type guard for Grants: `store` namespaces (not `__`-reserved), `net` origins, `rate` > 0; no other keys. */
export function isGrants(value: unknown): value is Grants {
  return fields(value, "grants", { "store?": listOf(grantableNs), "net?": listOf(isOrigin), "rate?": positive }) === null;
}

const OPS: { readonly [N in OpName]: Readonly<Record<string, Check>> } = {
  exec: {
    spec: (v) =>
      fields(v, "exec spec", {
        command: isCommand,
        "timeoutMs?": ms,
        "queueTimeoutMs?": ms,
        "reject?": bool,
        "maxBuffer?": int,
        "graceMs?": ms,
        "label?": str,
        "parent?": target,
        "trust?": trust,
        "grants?": isGrants,
      }) === null,
  },
  "cron.register": {
    spec: (v) =>
      fields(v, "job spec", {
        id: (x) => str(x) && JOB_ID.test(x as string),
        schedule: str,
        command: isCommand,
        "tz?": str,
        "catchUp?": catchUp,
        "maxRetries?": int,
        "backoffMs?": ms,
        "timeoutMs?": ms,
        "trust?": trust,
        "grants?": isGrants,
      }) === null,
    "start?": bool,
  },
  "cron.run": { id: str },
  "store.set": { ns: str, key: str, value: (v) => isJson(v), "ttl?": ms, "ifRev?": int },
  "store.delete": { ns: str, key: str },
  "store.clear": { ns: str },
  "net.fetch": {
    spec: (v) =>
      fields(v, "request spec", {
        url: str,
        "method?": (x) => METHODS.has(x as string),
        "headers?": headers,
        "body?": str,
        "cache?": cache,
        "dedup?": bool,
        "timeoutMs?": ms,
      }) === null,
  },
  control: { verb: (v) => VERBS.has(v as string), target, "reason?": str },
};

function opProblem(value: unknown): string | null {
  if (!isRec(value)) return "an op must be an object";
  const name = value["op"];
  if (typeof name !== "string" || !Object.hasOwn(OPS, name)) return `unknown op ${String(name)}`;
  return fields(value, `${name} op`, { op: str, ...OPS[name as OpName] });
}

function envelopeProblem(value: unknown): string | null {
  const bad = fields(value, "envelope", {
    v: (v) => v === 1,
    id: str,
    at: ms,
    origin: (v) => str(v) && ORIGIN.test(v as string),
    op: isRec,
    "trust?": trust,
    "grants?": isGrants,
  });
  return bad ?? opProblem((value as Rec)["op"]);
}
