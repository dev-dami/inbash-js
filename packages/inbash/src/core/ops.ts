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
import type { Command } from "./command.ts";
import type { CatchUp, ControllerId, Verb } from "./controller.ts";

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

export interface ExecSpec {
  readonly command: Command;
  /** Kill (TERM then KILL) after this many ms. Default none. */
  readonly timeoutMs?: number;
  /** Default true: non-zero exit makes the process `failed` and the thenable reject with ExecError. */
  readonly reject?: boolean;
  /** Per-stream capture cap for the ExecResult. Default 1 MiB; events are not capped. */
  readonly maxBuffer?: number;
  /** Grace between TERM and KILL on cancel. Default 2000. */
  readonly graceMs?: number;
  readonly label?: string;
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
  | { readonly op: "cron.register"; readonly spec: JobSpec }
  | { readonly op: "cron.run"; readonly id: string }
  | { readonly op: "store.set"; readonly ns: string; readonly key: string; readonly value: Json; readonly ttl?: number }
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
}

/** What dispatch resolves with: the controller the op created or touched. */
export interface OpResult {
  readonly envelope: OpEnvelope;
  readonly target: ControllerId | null;
}

export function isOp(value: unknown): value is Op {
  void value;
  throw new Error("not implemented");
}
