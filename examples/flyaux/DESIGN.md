# Flyaux: design

## Message

**Every fare from every seller, reconciled on your own machine, and you can watch it happen.**

Flyaux is a fare search. Its server keeps what must stay secret (auth, provider credentials, model inference, bookings). The busy work (dedup, currency maths, filtering, sorting, caching, periodic refresh) runs on a real Linux machine in the tab. The page shows that machine's work in a ledger beside the results.

## References (each loaded with WebFetch on 2026-12-10)

| Reference | What we take | What we leave |
|---|---|---|
| [KAYAK flights](https://www.kayak.com/flights) | The left filter rail as the main control surface: stops, airlines, booking sites, departure time bands, with "cheapest" as a sort and not a hero. Booking site as a filter is exactly our provider facet. | The ad slots, the price-alert upsell, the rounded result cards. |
| [Chrome DevTools: Network reference](https://developer.chrome.com/docs/devtools/network/reference) | A request table that tells the truth: fixed columns (name, status, type, size, time), a filter bar of type chips, one row per request with nothing merged out of sight. Our results table and the device ledger both work this way. | The grey 11px everything. Fares are read by people, not engineers. |
| [Linear: how we redesigned the UI](https://linear.app/now/how-we-redesigned-the-linear-ui) | Remove chrome until hierarchy carries the page. Less brand colour, more neutral, contrast tuned per theme rather than inverted. | The violet and the sidebar app shell. |
| [Split-flap display (Wikipedia)](https://en.wikipedia.org/wiki/Split-flap_display) | The airport departure board as the identity: one glyph per flap, fixed-width cells, black board, bright glyphs. The route header is a row of flaps that flip on a new search. | Literal mechanical skeuomorphism (no hinge shadows, no clack sounds). |
| Inbash docs `docs/DESIGN.md` (branch `agent/d0-docs`) | The "On this device" panel is the docs' ledger: IBM Plex Mono, warm paper, `seq source type data` rows, the six status colours and nothing else. | Everything outside that panel: Flyaux is a product with its own face. |

Tried and dropped: ITA Matrix (`matrix.itasoftware.com`, which returns an empty shell to a fetcher) and Google Flights (a consent redirect). Neither could be verified, so neither is cited.

## Type

- **Archivo Variable** (wdth 62-125, wght 100-900), self-hosted from `@fontsource-variable/archivo`. A grotesque drawn for headlines *and* small UI, with a real width axis: the route flaps and IATA codes use `wdth 62` (condensed, board-like); body and controls use `wdth 100`.
- **IBM Plex Mono** for figures that must line up: times, durations, flight numbers, prices, and the whole device panel (shared with the docs).
- Scale: route flaps 44/1 (mobile 32), result time 20/1.2 mono 500, price 20 mono 600, body 15/1.45, labels 11 Archivo 600 uppercase tracked +0.08em.
- All figures tabular. Prices right-aligned on the decimal edge.

## Palette

One accent: **signal yellow**, the colour of airport wayfinding. It is only ever a *fill* behind black text (selected sort, primary button, the cheapest marker, focus ring), never text on paper.

| Token | Light | Dark | Use |
|---|---|---|---|
| bg | `#F4F4F1` | `#0B0D10` | page |
| bg-2 | `#EAEAE5` | `#13161B` | rail, notice bar, table head |
| board | `#0E1116` | `#000000` | header strip (the departure board) |
| board-ink | `#F4F4F1` | `#ECEAE2` | glyphs on the board |
| ink | `#0E1116` | `#ECEAE2` | text |
| ink-2 | `#5A606B` | `#9AA0AA` | secondary text |
| rule | `#D5D6D0` | `#262A31` | hairlines |
| signal | `#FFC400` | `#FFC400` | accent fill, black text on it |
| sample | `#8A5A00` | `#E3B04B` | the "sample data" label |

The device panel uses the docs tokens (paper `#F3F0E8`/`#11110F`, idle, running, paused, failed and so on) so it reads as Inbash, not Flyaux. Dark mode is the board at night: near-black, warm-white glyphs, the same yellow.

## Layout

- **1440:** board strip (wordmark, route flaps, search form) on top, a one-line sample-data notice, then three columns: filter rail 240px, results (fluid, rows about 64px), device panel 400px.
- **390:** board strip stacks (flaps, then a 2x2 form). Filters become one horizontally scrolling chip row above the results. Result rows go to two lines. The device panel follows the results, full width.
- 4px spacing grid. Hairline rules between rows, no cards, no shadows, no gradients, radius 0 except 2px on inputs.

## Motion

The `motion` library. Two moves only: the route flaps flip (rotateX, staggered 30ms) when a search lands, and new ledger rows slide in (B2). `prefers-reduced-motion` gets neither.

## Honesty rules

- Every fare and rate is labelled sample data, at the top of the page and in the API JSON.
- Until card B2 wires the runtime, the device panel shows the declared job, the store keys it *will* write and an empty ledger. It never shows invented events.
- The results header names who computed the list ("page fallback, TypeScript") until the guest does.
