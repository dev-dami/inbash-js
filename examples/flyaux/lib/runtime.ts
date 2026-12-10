"use client";
/**
 * The ONE place Flyaux touches Inbash. Everything else in the page reads
 * `useFlyauxRuntime()` and renders what it says.
 *
 * Today (card F0) the browser runtime is not wired: `useBoot(null)` is called so
 * the hook path is real, but no machine is requested, no job is registered and
 * no event or store key exists. The panel says so instead of inventing data.
 *
 * Card B2 replaces the body of `useFlyauxRuntime` with:
 *   const boot = useBoot({ ... image, net: { guest: [location.host] } });
 *   runtime.cron.register(FLIGHT_SEARCH_JOB)
 *   useEvents({ ... }) for the ledger, useStoreKey(runtime.store(STORE_NS), key) for results,
 *   runtime.exec(sh`sh /app/search.sh ${from} ${to} ${date} ${cur}`) on each search.
 */
import { useBoot } from "@inbash/react";
import type { Boot } from "@inbash/react";
import type { JobInput, RuntimeEvent } from "inbash";

export const STORE_NS = "flyaux";

/** The spec's job, with `sh` instead of `node` (node is too heavy for the i386 guest). */
export const FLIGHT_SEARCH_JOB = {
  id: "flight-search",
  schedule: "*/5 * * * *",
  command: "sh /app/refresh.sh",
  catchUp: true,
} as const satisfies JobInput;

export function searchKey(from: string, to: string, date: string, currency: string): string {
  return `search:${from}-${to}-${date}:${currency}`;
}

export interface DeclaredKey {
  readonly key: string;
  readonly writer: string;
  readonly ttl: string;
}

export type FlyauxRuntime =
  | {
      readonly status: "pending";
      /** The card that wires the real runtime. */
      readonly card: "B2";
      readonly reason: string;
      readonly boot: Boot;
      readonly job: typeof FLIGHT_SEARCH_JOB;
      readonly jobState: "declared";
      readonly events: readonly RuntimeEvent[];
      readonly keys: readonly DeclaredKey[];
    };

export function useFlyauxRuntime(query: { from: string; to: string; date: string; currency: string }): FlyauxRuntime {
  const boot = useBoot(null);
  return {
    status: "pending",
    card: "B2",
    reason: "The browser runtime lands in card B2. Until then nothing on this panel is computed, and the results are sorted by page TypeScript.",
    boot,
    job: FLIGHT_SEARCH_JOB,
    jobState: "declared",
    events: [],
    keys: [
      { key: searchKey(query.from, query.to, query.date, query.currency), writer: "guest/search.sh", ttl: "300 s" },
      { key: "recent", writer: "guest/refresh.sh", ttl: "none" },
    ],
  };
}
