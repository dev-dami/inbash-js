/**
 * Page fallback: filter, convert and sort in page TypeScript, so the list is
 * usable before the guest is wired. It deliberately does NOT dedup: duplicate
 * seller rows stay visible until guest/search.sh does that work on-device.
 */
import type { Currency, Fare, FxResponse } from "./types.ts";

export type SortKey = "cheapest" | "fastest" | "earliest";
export type Band = "morning" | "afternoon" | "evening" | "night";

export interface Filters {
  readonly stops: ReadonlySet<number>;
  readonly carriers: ReadonlySet<string>;
  readonly providers: ReadonlySet<string>;
  readonly bands: ReadonlySet<Band>;
}

export interface Row extends Fare {
  readonly converted: number;
}

export function convert(amount: number, from: Currency, to: Currency, fx: FxResponse): number {
  return (amount / fx.rates[from]) * fx.rates[to];
}

export function band(dep: string): Band {
  const h = Number(dep.slice(11, 13));
  if (h >= 5 && h < 12) return "morning";
  if (h >= 12 && h < 18) return "afternoon";
  if (h >= 18 && h < 22) return "evening";
  return "night";
}

export const stopGroup = (stops: number): number => Math.min(stops, 2);

export function compute(fares: readonly Fare[], fx: FxResponse, currency: Currency, filters: Filters, sort: SortKey): Row[] {
  const rows = fares
    .filter(
      (f) =>
        (filters.stops.size === 0 || filters.stops.has(stopGroup(f.stops))) &&
        (filters.carriers.size === 0 || filters.carriers.has(f.carrier)) &&
        (filters.providers.size === 0 || filters.providers.has(f.provider)) &&
        (filters.bands.size === 0 || filters.bands.has(band(f.dep))),
    )
    .map((f) => ({ ...f, converted: convert(f.price.amount, f.price.currency, currency, fx) }));
  const by: Record<SortKey, (a: Row, b: Row) => number> = {
    cheapest: (a, b) => a.converted - b.converted,
    fastest: (a, b) => a.durationMin - b.durationMin || a.converted - b.converted,
    earliest: (a, b) => a.dep.localeCompare(b.dep) || a.converted - b.converted,
  };
  return rows.sort(by[sort]);
}

/** Cheapest converted price per facet value, for the rail. */
export function minBy<K>(fares: readonly Fare[], key: (f: Fare) => K, fx: FxResponse, currency: Currency): Map<K, number> {
  const out = new Map<K, number>();
  for (const f of fares) {
    const k = key(f);
    const v = convert(f.price.amount, f.price.currency, currency, fx);
    const cur = out.get(k);
    if (cur === undefined || v < cur) out.set(k, v);
  }
  return out;
}

const SYMBOL: Record<Currency, string> = { GBP: "£", USD: "$", EUR: "€", NGN: "₦" };

export function money(amount: number, currency: Currency, exact = false): string {
  const digits = exact && currency !== "NGN" ? 2 : 0;
  return `${SYMBOL[currency]}${amount.toLocaleString("en-GB", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export function duration(min: number): string {
  return `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, "0")}m`;
}
