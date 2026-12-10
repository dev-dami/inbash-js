/**
 * Response cache in store namespace `__net`. It talks to the Db kv API through
 * the narrow `NetKv` interface (the Store controller lands separately).
 *
 * An entry lives in kv for `ttl + staleWhileRevalidate` seconds; it is fresh
 * for `ttl` seconds after `storedAt` (gateway clock) and stale after that.
 */
import type { Json, RequestSpec } from "../../core/ops.ts";
import type { Db } from "../db/types.ts";

export const NET_NAMESPACE = "__net";

/** The slice of Db the cache needs. */
export type NetKv = Pick<Db, "kvGet" | "kvSet">;

export interface CachedResponse {
  readonly url: string;
  readonly status: number;
  readonly headers: readonly (readonly [string, string])[];
  readonly body: string;
  /** Raw body bytes. */
  readonly bytes: Uint8Array;
  readonly storedAt: number;
}

export type CacheLookup =
  | { readonly state: "fresh" | "stale"; readonly entry: CachedResponse }
  | { readonly state: "absent" };

/** FNV-1a, 32 bit, hex. Enough to tell bodies apart in a key. */
export function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * `host:` and `guest:` keys never share entries, so a host response fetched
 * with credentials never reaches the guest. Without an explicit key, the key
 * includes a hash of the (post-strip) request headers, so requests differing
 * only in Authorization never share an entry. Explicit keys are namespaced by
 * the URL origin. `spec` must be the gateway's resolved spec (absolute url, stripped headers).
 */
export function cacheKey(spec: RequestSpec, origin: "host" | "guest"): string {
  if (spec.cache?.key !== undefined) {
    let urlOrigin = spec.url;
    try {
      urlOrigin = new URL(spec.url).origin;
    } catch {}
    return `${origin}:key:${urlOrigin}:${spec.cache.key}`;
  }
  const headers = (spec.headers ?? []).map(([k, v]) => [k.toLowerCase(), v]);
  return `${origin}:${spec.method ?? "GET"} ${spec.url} ${hash(spec.body ?? "")} ${hash(JSON.stringify(headers))}`;
}

export async function cacheGet(kv: NetKv, key: string, ttlSeconds: number, now: number): Promise<CacheLookup> {
  const row = await kv.kvGet(NET_NAMESPACE, key);
  const entry = row ? asCached(row.value) : null;
  if (!entry) return { state: "absent" };
  return { state: now < entry.storedAt + ttlSeconds * 1000 ? "fresh" : "stale", entry };
}

export async function cachePut(kv: NetKv, key: string, entry: CachedResponse, ttlSeconds: number, swrSeconds: number): Promise<void> {
  const value: Json = { url: entry.url, status: entry.status, headers: entry.headers.map(([k, v]) => [k, v]), body64: toBase64(entry.bytes), storedAt: entry.storedAt };
  await kv.kvSet(NET_NAMESPACE, key, value, { ttl: ttlSeconds + swrSeconds });
}

function asCached(value: Json): CachedResponse | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as { readonly [key: string]: Json };
  const { url, status, headers, body64, storedAt } = v;
  if (typeof url !== "string" || typeof status !== "number" || typeof body64 !== "string" || typeof storedAt !== "number" || !Array.isArray(headers)) return null;
  const pairs = (headers as readonly Json[]).filter((h): h is readonly [string, string] => Array.isArray(h) && typeof h[0] === "string" && typeof h[1] === "string");
  let bytes: Uint8Array;
  try {
    bytes = fromBase64(body64);
  } catch {
    return null;
  }
  return { url, status, headers: pairs, body: new TextDecoder().decode(bytes), bytes, storedAt };
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
