/**
 * Allowlist policy for the net gateway. Pure functions, no I/O.
 *
 * Patterns: `self` (same origin as the page), `*` (any host), `*.example.com`
 * (subdomains only), `example.com` (hostname, any port), `example.com:8080`
 * (host with port; default ports compare equal, so `example.com:443` matches
 * `https://example.com`), `https://example.com` (exact origin). Trailing dots
 * are ignored. `*` allows any public host but not private or loopback
 * addresses (SSRF) unless `policy.private` is true or the host is listed
 * explicitly.
 */
import type { NetPolicy } from "../network.ts";

export const DEFAULT_POLICY: NetPolicy = { allow: ["self"], guest: [] };

/** Headers always dropped from guest-origin requests (policy.stripFromGuest adds to them), and from any request on a cross-origin redirect hop. Names ending in `*` are prefixes. */
export const DEFAULT_STRIP: readonly string[] = ["authorization", "cookie", "proxy-*"];

/** The page origin in a browser, undefined in Node (so `self` matches nothing there). */
export function pageOrigin(): string | undefined {
  const location = (globalThis as { location?: { origin?: unknown } }).location;
  return typeof location?.origin === "string" && location.origin !== "null" ? location.origin : undefined;
}

/** Hostname without brackets' case or a trailing dot. */
function normHost(host: string): string {
  return host.toLowerCase().replace(/\.$/, "");
}

function effectivePort(url: URL): string {
  return url.port || (url.protocol === "https:" ? "443" : "80");
}

export function matchesHost(url: URL, pattern: string, self: string | undefined): boolean {
  const p = pattern.trim().toLowerCase();
  const host = normHost(url.hostname);
  if (p === "self") {
    if (self === undefined) return false;
    try {
      const s = new URL(self);
      return s.protocol === url.protocol && normHost(s.hostname) === host && effectivePort(s) === effectivePort(url);
    } catch {
      return false;
    }
  }
  if (p === "*") return true;
  if (p.includes("://")) {
    try {
      const o = new URL(p);
      return o.protocol === url.protocol && normHost(o.hostname) === host && effectivePort(o) === effectivePort(url);
    } catch {
      return false;
    }
  }
  if (p.startsWith("*.")) return host.endsWith(normHost(p.slice(1)));
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(p);
  if (!m) return false;
  if (normHost(m[1]!) !== host) return false;
  return m[2] === undefined || m[2] === effectivePort(url);
}

/** Loopback, private, link-local and unspecified addresses (by URL hostname; URL already canonicalises IPv4 forms). */
export function isPrivateHost(url: URL): boolean {
  const host = normHost(url.hostname);
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  let v6 = host.startsWith("[") ? host.slice(1, -1) : null;
  if (v6 !== null) {
    const mapped = /^::ffff:(.+)$/.exec(v6);
    if (mapped) {
      const tail = mapped[1]!;
      if (tail.includes(".")) return isPrivateV4(tail);
      const [hi, lo] = tail.split(":").map((x) => parseInt(x, 16));
      return isPrivateV4(`${hi! >> 8}.${hi! & 255}.${lo! >> 8}.${lo! & 255}`);
    }
    v6 = v6.toLowerCase();
    return v6 === "::1" || v6 === "::" || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6);
  }
  return isPrivateV4(host);
}

function isPrivateV4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((x) => /^\d{1,3}$/.test(x))) return false;
  const [a, b] = parts.map(Number) as [number, number];
  return a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

const isWildcard = (pattern: string): boolean => {
  const p = pattern.trim();
  return p === "*" || p.startsWith("*.");
};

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
  const matched = list.filter((pattern) => matchesHost(url, pattern, self));
  if (matched.length === 0) return { ok: false, rule: `${name}: ${url.host} is not listed${list.length === 0 ? " (list is empty)" : ""}` };
  if (policy.private !== true && isPrivateHost(url) && matched.every(isWildcard)) {
    return { ok: false, rule: `policy.private: ${url.host} is a private or loopback address; list it explicitly or set private: true` };
  }
  return { ok: true, url };
}

/** Drop headers named in `strip` (case-insensitive; a trailing `*` matches a prefix). */
export function stripHeaders(headers: readonly (readonly [string, string])[], strip: readonly string[]): readonly (readonly [string, string])[] {
  const rules = strip.map((s) => s.toLowerCase());
  return headers.filter(([name]) => {
    const n = name.toLowerCase();
    return !rules.some((rule) => (rule.endsWith("*") ? n.startsWith(rule.slice(0, -1)) : n === rule));
  });
}
