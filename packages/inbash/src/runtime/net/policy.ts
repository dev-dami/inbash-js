/**
 * Allowlist policy for the net gateway. Pure functions, no I/O.
 *
 * Patterns: `self` (same origin as the page), `*` (any host), `*.example.com`
 * (subdomains only), `example.com` (hostname, any port), `example.com:8080`
 * (host with port), `https://example.com` (exact origin).
 */
import type { NetPolicy } from "../network.ts";

export const DEFAULT_POLICY: NetPolicy = { allow: ["self"], guest: [] };

/** Headers dropped from guest-origin requests unless the policy names its own list. Names ending in `*` are prefixes. */
export const DEFAULT_STRIP: readonly string[] = ["authorization", "cookie", "proxy-*"];

/** The page origin in a browser, undefined in Node (so `self` matches nothing there). */
export function pageOrigin(): string | undefined {
  const location = (globalThis as { location?: { origin?: unknown } }).location;
  return typeof location?.origin === "string" && location.origin !== "null" ? location.origin : undefined;
}

export function matchesHost(url: URL, pattern: string, self: string | undefined): boolean {
  const p = pattern.trim().toLowerCase();
  if (p === "self") return self !== undefined && url.origin === self;
  if (p === "*") return true;
  if (p.includes("://")) return url.origin === p.replace(/\/+$/, "");
  if (p.startsWith("*.")) return url.hostname.endsWith(p.slice(1));
  return p.includes(":") ? url.host === p : url.hostname === p;
}

export type PolicyVerdict = { readonly ok: true; readonly url: URL } | { readonly ok: false; readonly rule: string };

/** Which list applies (`allow` for host, `guest` for guest), and whether the URL is on it. */
export function checkPolicy(policy: NetPolicy, rawUrl: string, origin: "host" | "guest", self: string | undefined): PolicyVerdict {
  let url: URL;
  try {
    url = new URL(rawUrl, self);
  } catch {
    return { ok: false, rule: `invalid-url: ${rawUrl}` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, rule: `scheme: ${url.protocol}` };
  const list = origin === "guest" ? (policy.guest ?? []) : policy.allow;
  const name = origin === "guest" ? "policy.guest" : "policy.allow";
  if (list.some((pattern) => matchesHost(url, pattern, self))) return { ok: true, url };
  return { ok: false, rule: `${name}: ${url.host} is not listed${list.length === 0 ? " (list is empty)" : ""}` };
}

/** Drop headers named in `strip` (case-insensitive; a trailing `*` matches a prefix). */
export function stripHeaders(headers: readonly (readonly [string, string])[], strip: readonly string[]): readonly (readonly [string, string])[] {
  const rules = strip.map((s) => s.toLowerCase());
  return headers.filter(([name]) => {
    const n = name.toLowerCase();
    return !rules.some((rule) => (rule.endsWith("*") ? n.startsWith(rule.slice(0, -1)) : n === rule));
  });
}
