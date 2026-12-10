"use client";
import { useMemo, useState } from "react";
import { DevicePanel } from "./DevicePanel.tsx";
import { Flaps } from "./Flaps.tsx";
import { useFlyauxRuntime } from "@/lib/runtime.ts";
import { band, compute, duration, minBy, money, stopGroup } from "@/lib/fallback.ts";
import type { Band, Filters, SortKey } from "@/lib/fallback.ts";
import { CURRENCIES } from "@/lib/types.ts";
import type { Currency, FxResponse, SearchResponse } from "@/lib/types.ts";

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

function toggle<T>(set: ReadonlySet<T>, v: T): Set<T> {
  const next = new Set(set);
  if (next.has(v)) next.delete(v);
  else next.add(v);
  return next;
}

export function SearchApp({ search, fx, currency }: { search: SearchResponse; fx: FxResponse; currency: Currency }) {
  const { from, to, date } = search.query;
  const [filters, setFilters] = useState<Filters>({ stops: new Set(), carriers: new Set(), providers: new Set(), bands: new Set() });
  const [sort, setSort] = useState<SortKey>("cheapest");
  const rt = useFlyauxRuntime({ from, to, date, currency });

  const rows = useMemo(() => compute(search.fares, fx, currency, filters, sort), [search, fx, currency, filters, sort]);
  const facets = useMemo(
    () => ({
      stops: minBy(search.fares, (f) => stopGroup(f.stops), fx, currency),
      carriers: minBy(search.fares, (f) => f.carrier, fx, currency),
      providers: minBy(search.fares, (f) => f.provider, fx, currency),
      bands: minBy(search.fares, (f) => band(f.dep), fx, currency),
    }),
    [search, fx, currency],
  );
  const carriers = [...new Map(search.fares.map((f) => [f.carrier, f.carrierName])).entries()].sort();
  const providerName = new Map(search.providers.map((p) => [p.id, p.name]));
  const currencies = new Set(search.fares.map((f) => f.price.currency));
  const active = filters.stops.size + filters.carriers.size + filters.providers.size + filters.bands.size;
  const cheapest = rows.length ? Math.min(...rows.map((r) => r.converted)) : 0;

  function check<K extends keyof Filters>(key: K, value: Filters[K] extends ReadonlySet<infer V> ? V : never, label: string, hint: string, price?: number) {
    const set = filters[key] as ReadonlySet<typeof value>;
    return (
      <label className="opt" key={`${key}-${String(value)}`}>
        <input type="checkbox" checked={set.has(value)} onChange={() => setFilters((f) => ({ ...f, [key]: toggle(f[key] as ReadonlySet<typeof value>, value) }))} />
        <span className="opt-label">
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
          <Flaps from={from} to={to} />
          <form className="search" action="/" method="get">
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
        <b>Sample data.</b> {search.notice} Rates as of {fx.asOf.slice(0, 10)}.
      </p>

      <div className="layout">
        <aside className="rail" aria-label="Filters">
          <div className="rail-head">
            <span>Filters</span>
            {active > 0 ? (
              <button type="button" onClick={() => setFilters({ stops: new Set(), carriers: new Set(), providers: new Set(), bands: new Set() })}>
                Clear {active}
              </button>
            ) : null}
          </div>
          <fieldset>
            <legend>Stops</legend>
            {STOPS.map(([v, l]) => check("stops", v, l, "", facets.stops.get(v)))}
          </fieldset>
          <fieldset>
            <legend>Departure</legend>
            {BANDS.map(([v, l, h]) => check("bands", v, l, h, facets.bands.get(v)))}
          </fieldset>
          <fieldset>
            <legend>Airline</legend>
            {carriers.map(([code, name]) => check("carriers", code, name, code, facets.carriers.get(code)))}
          </fieldset>
          <fieldset>
            <legend>Seller</legend>
            {search.providers.map((p) => check("providers", p.id, p.name, p.currency, facets.providers.get(p.id)))}
          </fieldset>
        </aside>

        <main className="results" aria-labelledby="results-h">
          <div className="results-head">
            <div>
              <h1 id="results-h">
                {from} to {to} <span>{new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" })}</span>
              </h1>
              <p className="tally">
                {rows.length} of {search.fares.length} seller rows · {search.providers.length} sellers · {currencies.size} currencies, shown in {currency}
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
          <p className="computed">
            <span className="computed-k">computed by</span> page fallback (TypeScript): filter, FX, sort. Duplicate seller rows are kept on purpose; <code>guest/search.sh</code> dedups them on-device from card B2.
          </p>

          <ol className="fares">
            {rows.map((r) => {
              const nextDay = r.arr.slice(0, 10) !== r.dep.slice(0, 10);
              return (
                <li key={r.id} className={r.converted === cheapest ? "fare is-cheapest" : "fare"}>
                  <div className="f-times">
                    <span>{r.dep.slice(11, 16)}</span>
                    <span className="dash">–</span>
                    <span>{r.arr.slice(11, 16)}</span>
                    {nextDay ? <sup>+1</sup> : null}
                  </div>
                  <div className="f-carrier">
                    <span className="code">{r.carrier}</span>
                    <span>
                      {r.carrierName}
                      <small>{r.flight}</small>
                    </span>
                  </div>
                  <div className="f-dur">
                    {duration(r.durationMin)}
                    <small>
                      {from}–{to}
                    </small>
                  </div>
                  <div className="f-stops">
                    {r.stops === 0 ? "Nonstop" : `${r.stops} stop${r.stops > 1 ? "s" : ""}`}
                    <small>{r.via.join(", ") || "direct"}</small>
                  </div>
                  <div className="f-seller">
                    {providerName.get(r.provider)}
                    <small>{money(r.price.amount, r.price.currency, true)}</small>
                  </div>
                  <div className="f-price">
                    {money(r.converted, currency)}
                    {r.converted === cheapest ? <small className="tag">Cheapest</small> : <small>economy</small>}
                  </div>
                </li>
              );
            })}
          </ol>
          {rows.length === 0 ? <p className="none">No seller rows match these filters.</p> : null}
        </main>

        <DevicePanel rt={rt} />
      </div>
    </>
  );
}
