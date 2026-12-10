"use client";
import { useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import { DevicePanel, DeviceStrip } from "./DevicePanel.tsx";
import { Flaps } from "./Flaps.tsx";
import { useFlyauxRuntime } from "@/lib/runtime.ts";
import { band, compute, convert, duration, money, stopGroup } from "@/lib/fallback.ts";
import { sampleSearch } from "@/lib/sample.ts";
import { CURRENCIES } from "@/lib/types.ts";
import type { Band, Currency, Fare, FxResponse, GuestResult, Query, SearchResponse, SortKey } from "@/lib/types.ts";

const BANDS: readonly [Band, string, string][] = [
  ["morning", "Morning", "05-12"],
  ["afternoon", "Afternoon", "12-18"],
  ["evening", "Evening", "18-22"],
  ["night", "Night", "22-05"],
];
const STOPS: readonly [number, string][] = [
  [0, "Nonstop"],
  [1, "1 stop"],
  [2, "2+ stops"],
];
const SORTS: readonly [SortKey, string][] = [
  ["cheapest", "Cheapest"],
  ["fastest", "Fastest"],
  ["earliest", "Earliest"],
];

interface Filters {
  readonly stops: ReadonlySet<number>;
  readonly carriers: ReadonlySet<string>;
  readonly sellers: ReadonlySet<string>;
  readonly bands: ReadonlySet<Band>;
}
const NO_FILTERS: Filters = { stops: new Set(), carriers: new Set(), sellers: new Set(), bands: new Set() };

/** One rendered row, from the guest result or (before ready) the page fallback. */
interface View {
  readonly id: string;
  readonly dep: string;
  readonly arr: string;
  readonly carrier: string;
  readonly carrierName: string;
  readonly durationMin: number;
  readonly stops: number;
  readonly seller: string;
  readonly sellers: readonly string[];
  readonly band: Band;
  readonly converted: number;
}

function toggle<T>(set: ReadonlySet<T>, v: T): Set<T> {
  const next = new Set(set);
  if (next.has(v)) next.delete(v);
  else next.add(v);
  return next;
}

const IATA = /^[A-Z]{3}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function queryFromUrl(fallback: Query): Query {
  const p = new URLSearchParams(location.search);
  const code = (v: string | null, d: string) => (v && IATA.test(v.toUpperCase()) ? v.toUpperCase() : d);
  const cur = p.get("cur")?.toUpperCase();
  return {
    from: code(p.get("from"), fallback.from),
    to: code(p.get("to"), fallback.to),
    date: DATE.test(p.get("date") ?? "") ? p.get("date")! : fallback.date,
    currency: CURRENCIES.find((c) => c === cur) ?? fallback.currency,
  };
}

/** The guest's list, in the guest's order for this sort. No recomputation: index lookups only. */
function guestRows(g: GuestResult, sort: SortKey): View[] {
  return g.order[sort].map((i) => {
    const r = g.results[i]!;
    return {
      id: `${r.carrier}-${r.flight}-${r.dep}`,
      dep: r.dep,
      arr: r.arr,
      carrier: r.carrier,
      carrierName: r.carrierName,
      durationMin: r.durationMin,
      stops: r.stops,
      seller: r.provider,
      sellers: r.offers.map((o) => o.provider),
      band: r.band,
      converted: r.converted,
    };
  });
}

function fallbackRows(fares: readonly Fare[], fx: FxResponse, currency: Currency, sort: SortKey): View[] {
  return compute(fares, fx, currency, { stops: new Set(), carriers: new Set(), providers: new Set(), bands: new Set() }, sort).map((r) => ({
    id: r.id,
    dep: r.dep,
    arr: r.arr,
    carrier: r.carrier,
    carrierName: r.carrierName,
    durationMin: r.durationMin,
    stops: r.stops,
    seller: r.provider,
    sellers: [r.provider],
    band: band(r.dep),
    converted: r.converted,
  }));
}

function fallbackFacets(fares: readonly Fare[], fx: FxResponse, currency: Currency): GuestResult["facets"] {
  const out = { stops: {} as Record<string, number>, carriers: {} as Record<string, number>, sellers: {} as Record<string, number>, bands: {} as Record<string, number> };
  const put = (m: Record<string, number>, k: string, v: number) => {
    if (m[k] === undefined || v < m[k]!) m[k] = v;
  };
  for (const f of fares) {
    const v = convert(f.price.amount, f.price.currency, currency, fx);
    put(out.stops, String(stopGroup(f.stops)), v);
    put(out.carriers, f.carrier, v);
    put(out.sellers, f.provider, v);
    put(out.bands, band(f.dep), v);
  }
  return out;
}

export function SearchApp({ search: initial, fx, currency: initialCurrency }: { search: SearchResponse; fx: FxResponse; currency: Currency }) {
  const [query, setQuery] = useState<Query>({ ...initial.query, currency: initialCurrency });
  const { from, to, date, currency } = query;
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [sort, setSort] = useState<SortKey>("cheapest");
  const rt = useFlyauxRuntime(query);

  // Back/forward restore the query the URL names; no reload.
  useEffect(() => {
    const onPop = () => setQuery((q) => queryFromUrl(q));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const next = queryFromUrl(query);
    const f = String(data.get("from") ?? "").toUpperCase();
    const t = String(data.get("to") ?? "").toUpperCase();
    const d = String(data.get("date") ?? "");
    const c = String(data.get("cur") ?? "");
    const q: Query = {
      from: IATA.test(f) ? f : next.from,
      to: IATA.test(t) && t !== f ? t : next.to,
      date: DATE.test(d) ? d : next.date,
      currency: CURRENCIES.find((x) => x === c) ?? next.currency,
    };
    history.pushState(null, "", `/?${new URLSearchParams({ from: q.from, to: q.to, date: q.date, cur: q.currency })}`);
    setFilters(NO_FILTERS);
    setQuery(q);
  }

  // The page's sample payload for this query: only used by the labelled fallback.
  const sample = useMemo(
    () => (initial.query.from === from && initial.query.to === to && initial.query.date === date ? initial : sampleSearch(from, to, date)),
    [initial, from, to, date],
  );
  const guest = rt.entry?.value;
  const all = useMemo(() => (guest ? guestRows(guest, sort) : fallbackRows(sample.fares, fx, currency, sort)), [guest, sample, fx, currency, sort]);
  const facets = useMemo(() => guest?.facets ?? fallbackFacets(sample.fares, fx, currency), [guest, sample, fx, currency]);
  const providers = guest?.providers ?? sample.providers;
  const providerName = new Map(providers.map((p) => [p.id, p.name]));

  // Page filters are a view over the guest's list: they hide rows, never reorder or recompute them.
  const rows = all.filter(
    (r) =>
      (filters.stops.size === 0 || filters.stops.has(stopGroup(r.stops))) &&
      (filters.carriers.size === 0 || filters.carriers.has(r.carrier)) &&
      (filters.sellers.size === 0 || r.sellers.some((s) => filters.sellers.has(s))) &&
      (filters.bands.size === 0 || filters.bands.has(r.band)),
  );
  const carriers = [...new Map(all.map((r) => [r.carrier, r.carrierName])).entries()].sort();
  const active = filters.stops.size + filters.carriers.size + filters.sellers.size + filters.bands.size;
  const cheapest = all.length ? Math.min(...all.map((r) => r.converted)) : 0;
  const searching = rt.run?.phase === "running";
  // What this device failed at, if it did: the header then says so instead of "Searching…".
  const failed = rt.boot.error ? "boot" : rt.setup === "failed" ? "set up" : rt.run?.phase === "failed" ? "run the search" : null;

  function check<K extends keyof Filters>(key: K, value: Filters[K] extends ReadonlySet<infer V> ? V : never, label: string, hint: string, price?: number) {
    const set = filters[key] as ReadonlySet<typeof value>;
    return (
      <label className="opt" key={`${key}-${String(value)}`}>
        <input type="checkbox" checked={set.has(value)} onChange={() => setFilters((f) => ({ ...f, [key]: toggle(f[key] as ReadonlySet<typeof value>, value) }))} />
        <span className="opt-label" title={hint ? `${label} ${hint}` : label}>
          {label}
          {hint ? <small>{hint}</small> : null}
        </span>
        <span className="opt-price">{price === undefined ? "—" : money(price, currency)}</span>
      </label>
    );
  }

  return (
    <>
      <header className="board">
        <div className="board-inner">
          <a className="wordmark" href="/">
            fly<span>aux</span>
          </a>
          <Flaps from={from} to={to} date={date} />
          <form className="search" onSubmit={submit} key={`${from}${to}${date}${currency}`}>
            <label>
              <span>From</span>
              <input name="from" defaultValue={from} maxLength={3} pattern="[A-Za-z]{3}" required autoComplete="off" />
            </label>
            <label>
              <span>To</span>
              <input name="to" defaultValue={to} maxLength={3} pattern="[A-Za-z]{3}" required autoComplete="off" />
            </label>
            <label className="wide">
              <span>Date</span>
              <input name="date" type="date" defaultValue={date} required />
            </label>
            <label>
              <span>Pay in</span>
              <select name="cur" defaultValue={currency}>
                {CURRENCIES.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </select>
            </label>
            <button type="submit">Search</button>
          </form>
        </div>
      </header>

      <p className="notice" role="note">
        <b>Sample data.</b> {initial.notice} Rates as of {fx.asOf.slice(0, 10)}.
      </p>

      <div className="layout">
        <aside className="rail" aria-label="Filters">
          <div className="rail-head">
            <span>Filters</span>
            {active > 0 ? (
              <button type="button" onClick={() => setFilters(NO_FILTERS)}>
                Clear {active}
              </button>
            ) : null}
          </div>
          <fieldset>
            <legend>Stops</legend>
            {STOPS.map(([v, l]) => check("stops", v, l, "", facets.stops[String(v)]))}
          </fieldset>
          <fieldset>
            <legend>Departure</legend>
            {BANDS.map(([v, l, h]) => check("bands", v, l, h, facets.bands[v]))}
          </fieldset>
          <fieldset>
            <legend>Airline</legend>
            {carriers.map(([code, name]) => check("carriers", code, name, code, facets.carriers[code]))}
          </fieldset>
          <fieldset>
            <legend>Seller</legend>
            {providers.map((p) => check("sellers", p.id, p.name, p.currency, facets.sellers[p.id]))}
          </fieldset>
        </aside>

        <main className="results" aria-labelledby="results-h" aria-busy={searching} data-source={guest ? "guest" : "fallback"}>
          <DeviceStrip rt={rt} />
          <div className="results-head">
            <div>
              <h1 id="results-h">
                {from} to {to}{" "}
                <span>{new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" })}</span>
              </h1>
              <p className="tally">
                {guest
                  ? `${rows.length} of ${guest.count} flights · ${guest.rawRows} seller rows merged · ${guest.currencies} currencies, shown in ${currency}`
                  : `${rows.length} seller rows · duplicates not merged yet · shown in ${currency}`}
              </p>
            </div>
            <div className="sort" role="radiogroup" aria-label="Sort">
              {SORTS.map(([k, l]) => (
                <button key={k} type="button" role="radio" aria-checked={sort === k} onClick={() => setSort(k)}>
                  {l}
                </button>
              ))}
            </div>
          </div>
          <p className={guest ? "computed" : "computed is-fallback"}>
            <span className="computed-k">computed by</span>
            {guest ? (
              <>
                {rt.run?.via === "cache" ? (
                  <>
                    this device, <span className="nb">from its on-device cache in {rt.run.ms ?? 0} ms</span>{" "}
                    <span className="nb">(first run {guest.guest.ms.fetch + guest.guest.ms.reconcile + guest.guest.ms.facets} ms).</span>
                  </>
                ) : (
                  <>
                    this device, <span className="nb">in {guest.guest.ms.fetch + guest.guest.ms.reconcile + guest.guest.ms.facets} ms:</span> Alpine Linux in your tab ran{" "}
                    <code>search.sh</code> (merge, convert, sort in jq; filter in sqlite3).
                  </>
                )}
              </>
            ) : failed ? (
              <>
                the page: a TypeScript preview of the same sample rows, with duplicates.{" "}
                <span className="nb">This device failed to {failed}, so the sample preview is shown.</span>
              </>
            ) : (
              <>
                {searching || !rt.ready ? "the page, for now: " : "the page: "}
                a TypeScript preview of the same sample rows, with duplicates. {rt.ready ? "Searching on this device…" : "This device takes over when its machine is ready."}
              </>
            )}
          </p>

          <div className="fares-head" aria-hidden>
            <span>Depart–Arrive</span>
            <span>Airline</span>
            <span>Duration</span>
            <span>Stops</span>
            <span>Seller</span>
            <span>Price</span>
          </div>
          <ol className="fares">
            {rows.map((r) => {
              const nextDay = r.arr.slice(0, 10) !== r.dep.slice(0, 10);
              const isCheapest = r.converted === cheapest;
              return (
                <li key={r.id} className={isCheapest ? "fare is-cheapest" : "fare"}>
                  <div className="f-times">
                    <span>{r.dep.slice(11, 16)}</span>
                    <span className="dash">–</span>
                    <span>{r.arr.slice(11, 16)}</span>
                    {nextDay ? <sup>+1</sup> : null}
                  </div>
                  <div className="f-carrier">
                    <span className="code">{r.carrier}</span>
                    <span className="name" title={r.carrierName}>
                      {r.carrierName}
                    </span>
                  </div>
                  <div className="f-dur">{duration(r.durationMin)}</div>
                  <div className="f-stops">{r.stops === 0 ? "Nonstop" : `${r.stops} stop${r.stops > 1 ? "s" : ""}`}</div>
                  <div className="f-seller" title={r.sellers.map((s) => providerName.get(s) ?? s).join(", ")}>
                    {providerName.get(r.seller)}
                    {r.sellers.length > 1 ? <small> +{r.sellers.length - 1}</small> : null}
                  </div>
                  <div className="f-price">
                    {money(r.converted, currency)}
                    {isCheapest ? <small className="tag">Cheapest</small> : null}
                  </div>
                </li>
              );
            })}
          </ol>
          {rows.length === 0 ? <p className="none">No flights match these filters.</p> : null}
        </main>

        <DevicePanel rt={rt} shown={rows.length} />
      </div>
    </>
  );
}
