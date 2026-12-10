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

/**
 * Loopback, private, link-local, CGNAT, benchmarking, multicast and
 * unspecified addresses (by URL hostname; URL already canonicalises IPv4
 * forms). IPv6 forms that embed an IPv4 address (::ffff:0:0/96 mapped,
 * ::/96 compatible, 64:ff9b::/96 NAT64) are judged by the embedded address.
 */
export function isPrivateHost(url: URL): boolean {
  const host = normHost(url.hostname);
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (!host.startsWith("[")) return isPrivateV4(host);
  const w = parseV6(host.slice(1, -1));
  if (w === null) return false;
  const v4 = (): string => `${w[6]! >> 8}.${w[6]! & 255}.${w[7]! >> 8}.${w[7]! & 255}`;
  const zero = (from: number, to: number): boolean => w.slice(from, to).every((x) => x === 0);
  if (zero(0, 5) && w[5] === 0xffff) return isPrivateV4(v4()); // ::ffff:0:0/96 mapped
  if (zero(0, 6)) return isPrivateV4(v4()); // ::/96 compatible, includes :: and ::1 (0.0.0.0/8)
  if (w[0] === 0x64 && w[1] === 0xff9b && zero(2, 6)) return isPrivateV4(v4()); // 64:ff9b::/96 NAT64
  const w0 = w[0]!;
  return (w0 & 0xfe00) === 0xfc00 || (w0 & 0xffc0) === 0xfe80 || (w0 & 0xffc0) === 0xfec0; // fc00::/7, fe80::/10, fec0::/10
}

/** Eight 16-bit words, or null if not an IPv6 literal. Accepts `::` and a trailing dotted IPv4. */
function parseV6(text: string): number[] | null {
  let s = text.toLowerCase();
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (dotted) {
    const b = dotted[2]!.split(".").map(Number);
    if (b.some((x) => x > 255)) return null;
    s = `${dotted[1]}${((b[0]! << 8) | b[1]!).toString(16)}:${((b[2]! << 8) | b[3]!).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const words = (part: string): number[] | null => {
    if (part === "") return [];
    const out = part.split(":").map((x) => (/^[0-9a-f]{1,4}$/.test(x) ? parseInt(x, 16) : NaN));
    return out.some(Number.isNaN) ? null : out;
  };
  const head = words(halves[0]!);
  const tail = halves.length === 2 ? words(halves[1]!) : [];
  if (head === null || tail === null) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;
  return fill < 1 ? null : [...head, ...new Array<number>(fill).fill(0), ...tail];
}

function isPrivateV4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((x) => /^\d{1,3}$/.test(x))) return false;
  const [a, b, c] = parts.map(Number) as [number, number, number];
  return (
    a === 127 ||
    a === 10 ||
    a === 0 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127) || // 100.64/10 CGNAT
    (a === 192 && b === 0 && c === 0) || // 192.0.0/24 IETF protocol assignments
    (a === 198 && (b === 18 || b === 19)) || // 198.18/15 benchmarking
    (a >= 224 && a <= 239) || // 224/4 multicast
    a >= 240 // 240/4 reserved, incl. 255.255.255.255 broadcast
  );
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
