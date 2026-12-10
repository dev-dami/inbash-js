/** Wire shapes of Flyaux's own API routes. Shared by the routes, the page and guest/search.sh. */

export type Currency = "USD" | "GBP" | "EUR" | "NGN";
export const CURRENCIES: readonly Currency[] = ["GBP", "USD", "EUR", "NGN"];

export interface Provider {
  readonly id: string;
  readonly name: string;
  readonly currency: Currency;
}

/** One row as one provider returned it. The same flight appears under several providers. */
export interface Fare {
  readonly id: string;
  readonly provider: string;
  readonly carrier: string;
  readonly carrierName: string;
  /** e.g. "TK 626". Together with carrier and dep, the dedup key. */
  readonly flight: string;
  /** Local time at origin, ISO without zone (sample data). */
  readonly dep: string;
  readonly arr: string;
  readonly durationMin: number;
  readonly stops: number;
  readonly via: readonly string[];
  readonly cabin: "economy";
  readonly price: { readonly amount: number; readonly currency: Currency };
}

export interface SearchResponse {
  readonly sample: true;
  readonly notice: string;
  readonly query: { readonly from: string; readonly to: string; readonly date: string };
  readonly providers: readonly Provider[];
  readonly fares: readonly Fare[];
}

export interface FxResponse {
  readonly sample: true;
  readonly notice: string;
  readonly base: "USD";
  readonly asOf: string;
  /** Units of each currency per 1 USD. */
  readonly rates: Readonly<Record<Currency, number>>;
}

/** A search as the page asks for it. */
export interface Query {
  readonly from: string;
  readonly to: string;
  readonly date: string;
  readonly currency: Currency;
}

export type Band = "morning" | "afternoon" | "evening" | "night";
export type SortKey = "cheapest" | "fastest" | "earliest";

/** One seller's offer for a reconciled flight. */
export interface Offer {
  readonly provider: string;
  readonly price: { readonly amount: number; readonly currency: Currency };
  readonly converted: number;
}

/** One real flight after dedup: the cheapest seller's row plus every seller's offer. */
export interface GuestRow extends Fare {
  readonly converted: number;
  readonly band: Band;
  readonly offers: readonly Offer[];
}

/**
 * What guest/search.sh writes to `store("flights")` under `search:v2:FROM-TO-DATE:CUR`
 * (reconcile.jq + facets.sql). Computed in the guest; the page only renders it.
 */
export interface GuestResult {
  /** Schema version (RESULT_V in guest-result.ts); any other value is a cache miss. */
  readonly v: 2;
  readonly sample: true;
  readonly query: { readonly from: string; readonly to: string; readonly date: string };
  readonly currency: Currency;
  readonly fxAsOf: string;
  /** Seller rows before dedup. */
  readonly rawRows: number;
  /** Distinct seller currencies converted. */
  readonly currencies: number;
  /** Flights after dedup. */
  readonly count: number;
  readonly providers: readonly Provider[];
  readonly results: readonly GuestRow[];
  /** Row indexes per sort, computed by jq. */
  readonly order: Readonly<Record<SortKey, readonly number[]>>;
  /** Cheapest converted price per facet value, computed by sqlite3. Keys are strings (JSON objects). */
  readonly facets: {
    readonly stops: Readonly<Record<string, number>>;
    readonly carriers: Readonly<Record<string, number>>;
    readonly sellers: Readonly<Record<string, number>>;
    readonly bands: Readonly<Record<string, number>>;
  };
  readonly guest: { readonly host: string; readonly ms: { readonly fetch: number; readonly reconcile: number; readonly facets: number } };
}
