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
