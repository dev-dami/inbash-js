/**
 * net: one host-side gateway for every request, from app code and from the
 * guest (`inbash fetch`), with policy, dedup and cache. Requests are
 * Controller<"request">: hold, release, abort, inspect, observe.
 *
 * CORS truth: the gateway runs in the page, so it is bound by CORS like any
 * fetch. It cannot reach providers that do not allow your origin, and it never
 * holds provider credentials. Flyaux points it at its own backend routes, which
 * keep credentials and talk to providers server side.
 */
import type { Controller, Listener, Snapshot, Unsubscribe } from "../core/controller.ts";
import type { RequestSpec } from "../core/ops.ts";

/**
 * Host patterns: `api.flyaux.com`, `*.flyaux.com`, `self` (page origin).
 * Default policy: allow `self` only. Guest requests need an explicit `guest` list.
 */
export interface NetPolicy {
  readonly allow: readonly string[];
  /** Hosts the guest may reach via `inbash fetch` or the fetch NIC. Default []. */
  readonly guest?: readonly string[];
  /** Request headers dropped from guest requests. Default authorization, cookie, proxy-*. */
  readonly stripFromGuest?: readonly string[];
  readonly maxConcurrent?: number;
}

export interface NetResponseData {
  readonly url: string;
  readonly status: number;
  readonly headers: readonly (readonly [string, string])[];
  readonly body: string;
  readonly cache: "hit" | "miss" | "bypass" | "coalesced" | "stale";
}

/** Data plus helpers; crosses tabs as NetResponseData. */
export interface NetResponse extends NetResponseData {
  readonly ok: boolean;
  readonly json: <T = unknown>() => T;
  readonly text: () => string;
}

export interface Request extends Controller<"request">, PromiseLike<NetResponse> {
  readonly spec: RequestSpec;
}

export interface NetController {
  readonly fetch: (input: string | RequestSpec, init?: Omit<RequestSpec, "url"> & { readonly start?: boolean }) => Request;
  readonly policy: () => NetPolicy;
  /** Replace the policy. Takes effect for requests dispatched after the call. */
  readonly setPolicy: (policy: NetPolicy) => void;
  readonly list: () => readonly Request[];
  readonly observe: (listener: Listener<readonly Snapshot<"request">[]>) => Unsubscribe;
}

export type NetErrorCode = "blocked" | "timeout" | "aborted" | "network" | "cors";

export class NetError extends Error {
  readonly code: NetErrorCode;
  constructor(code: NetErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}
