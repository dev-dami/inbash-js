/**
 * The versioned contract between guest/search.sh and the page. reconcile.jq stamps
 * `v: RESULT_V` and the key carries `v2`; any stored value that does not match
 * (an older shape, another version, not an object) is a cache miss, so the page
 * re-runs search.sh instead of rendering a value it cannot read.
 * Bump RESULT_V here, in reconcile.jq and in search.sh's key together.
 */
import type { Entry } from "@dev-dami/inbash";
import type { GuestResult, Query } from "./types.ts";

export const RESULT_V = 2;

/** A store entry holding a guest result. The store is typed `Json`; search.sh writes this shape. */
export type GuestEntry = Omit<Entry, "value"> & { readonly value: GuestResult };

export function searchKey(q: Query): string {
  return `search:v${RESULT_V}:${q.from}-${q.to}-${q.date}:${q.currency}`;
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** The entry if its value is a current-version guest result, else undefined (a miss). */
export function asGuest(e: Entry | undefined): GuestEntry | undefined {
  const v: unknown = e?.value;
  if (!isObject(v) || v.v !== RESULT_V) return undefined;
  if (!Array.isArray(v.results) || !isObject(v.order) || !isObject(v.facets) || !isObject(v.guest)) return undefined;
  return e as unknown as GuestEntry;
}
