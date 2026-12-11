/**
 * net: one host-side gateway for every request, from app code and from the
 * guest (`inbash fetch`), with policy, dedup and cache. Requests are
 * Controller<"request">: hold, release, abort, inspect, observe.
 *
 * CORS truth: the gateway runs in the page, so it is bound by CORS like any
 * fetch. It cannot reach providers that do not allow your origin, and it never
 * holds provider credentials. Flyaux points it at its own backend routes, which
 * keep credentials and talk to providers server side.
 *
 * Redirects are followed by hand (`redirect: "manual"`, at most 5 hops): every
 * hop is re-checked against the policy and re-stripped, and a cross-origin hop
 * also drops Authorization, Cookie and Proxy-*. Every other request header
 * (X-Api-Key, custom tokens, anything not in the strip lists) IS forwarded to
 * an allowlisted cross-origin hop: keep secrets in Authorization/Cookie, or
 * allowlist only hosts you trust with them. An https -> http redirect fails
 * closed with NetError("blocked") and blockedBy "downgrade", even when both
 * URLs are allowlisted. In a browser, a manual redirect
 * comes back as an `opaqueredirect` response with no status or Location (the
 * browser hides the target so page code cannot read cross-origin redirects).
 * The gateway cannot check a target it cannot see, so it fails closed with
 * NetError("blocked"); point the request at the final URL instead.
 *
 * SSRF: `*` and `*.domain` patterns never match private or loopback addresses
 * (127.0.0.0/8, 0.0.0.0/8, 10/8, 172.16/12, 192.168/16, 169.254/16,
 * 100.64/10, 192.0.0/24, 198.18/15, 224/4, ::1, ::, fc00::/7, fe80::/10,
 * fec0::/10, localhost, and IPv4-mapped ::ffff:0:0/96, IPv4-compatible ::/96
 * and NAT64 64:ff9b::/96 forms of those) unless `private: true`. List such a
 * host explicitly (`127.0.0.1`, `10.0.0.5:8080`) to allow it.
 *
 * `policy.private` is NOT an SSRF boundary in Node. The check sees the URL
 * only, never the resolved address: a public name that resolves to a private
 * address (or re-resolves to one between checks, DNS rebinding) is not
 * caught. Server-side callers that need SSRF protection must pin and check
 * the resolved IP themselves (custom lookup / agent) or run behind an egress
 * proxy. In a browser the same gap exists but the page cannot reach much the
 * user's own browser could not already reach.
 *
 * Body progress is reported as `request.progress {bytes, phase: "body"}`
 * (throttled to one per 50 ms); `request.response` fires once at headers
 * (bytes 0) and once at completion (final bytes).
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
  /** Extra request headers dropped from guest requests, added to the defaults (authorization, cookie, proxy-*), never replacing them. */
  readonly stripFromGuest?: readonly string[];
  readonly maxConcurrent?: number;
  /** Response body cap in bytes. Default 8 MiB. Over it: upstream aborted, NetError("too-large"), nothing cached. */
  readonly maxBytes?: number;
  /** fetch `credentials` for host requests. Default "omit". Guest requests always use "omit". */
  readonly credentials?: "omit" | "same-origin" | "include";
  /** Let `*` / `*.domain` patterns match private and loopback addresses. Default false. A URL check only, not an SSRF boundary in Node (DNS rebinding); see the module note. */
  readonly private?: boolean;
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
  /** The raw body bytes (for binary bodies, where `body` text is lossy). */
  readonly bytes: () => Uint8Array;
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

export type NetErrorCode = "blocked" | "timeout" | "aborted" | "network" | "cors" | "too-large";

export class NetError extends Error {
  readonly code: NetErrorCode;
  constructor(code: NetErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}
