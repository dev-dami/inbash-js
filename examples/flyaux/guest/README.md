# Flyaux guest scripts

These scripts run **inside the Inbash machine in the browser tab**: Alpine Linux on an emulated i386 CPU (v86). They do the busy work of a fare search on the visitor's own device. The Flyaux server keeps everything that has to stay secret.

| File | What it does |
|---|---|
| `search.sh FROM TO DATE [CURRENCY]` | One search: fetch fares and rates, reconcile, add facets, write the result to the store |
| `reconcile.jq` | Convert every seller row to one currency, merge duplicate rows of the same flight (cheapest seller wins), sort |
| `facets.sql` | Cheapest price per stops group, airline and seller, for the filter rail |
| `refresh.sh` | The cron job: re-runs every recent search so cached results stay fresh while the tab is open |

## What runs where

| Work | Where | Why |
|---|---|---|
| Fare search against providers, provider credentials | Server (`/api/search`) | Credentials never reach the browser |
| FX rates source | Server (`/api/fx`) | One trusted rate table for every visitor |
| LLM inference (natural-language search, later) | Server | Model keys and cost stay server-side |
| Auth, bookings, payment | Server | Anything that changes money or identity stays server-side |
| Dedup of seller rows, currency maths, sorting | Browser guest (`reconcile.jq`) | Pure computation over data the visitor already received |
| Filter facets | Browser guest (`facets.sql`) | Same |
| Result cache (TTL 300 s) and recent searches | Browser guest (Inbash store) | Per-visitor state, no server round-trip |
| Periodic refresh (every 5 min) | Browser guest (Inbash cron) | Runs only while the visitor has the tab open |

The page shows the guest's work in the "On this device" panel. Until card B2 wires the runtime, the page computes the same list in TypeScript (`lib/fallback.ts`) and says so.

## Why `sh` + `jq` + `sqlite3`, not `node`

The guest is a 32-bit x86 CPU emulated in WebAssembly. Starting `node` there costs seconds and tens of MB of guest RAM per run; a cron job that fires every five minutes cannot pay that. busybox `sh`, `jq` and the `sqlite3` CLI start in milliseconds, are already in the Alpine image, and cover the job: JSON reshaping (`jq`) and grouped aggregates (`sqlite3` with JSON1). That is why the job's command is `sh /app/refresh.sh`, not `node refresh.js`.

## Why `inbash fetch`, not `curl https://`

The guest has no network card and no TLS stack this sprint. `inbash fetch` sends the request as an RPC frame to the host, where the Inbash net policy gateway checks it against the allowlist (`net: { guest: [location.host] }`), performs it with the browser's own `fetch`, records it in the event stream and returns the body. Two consequences:

- The URL must be **absolute**. The guest does not know the page's origin, so the runtime passes it in the env as `FLYAUX_ORIGIN`. If it is unset, `search.sh` reads `inbash store get flights origin`. The cron job (`refresh.sh`) runs without that env, so it always uses the stored origin. The page overwrites `origin` on every setup (each boot or restore), so the stored value follows wherever the page is served from now; a job that fires before setup has finished uses the last page's origin.
- Only hosts the page allows are reachable. The guest cannot call providers directly, which is the point: it only ever sees what Flyaux's own API returns.

## Script to Inbash primitive

| Script step | Primitive | Host side |
|---|---|---|
| Page runs `sh /app/search.sh LHR JFK 2026-12-20 GBP` on each search | **exec** | `runtime.exec(sh\`sh /app/search.sh ${from} ${to} ${date} ${cur}\`)`; stdout is the one-line summary |
| `refresh.sh` every 5 minutes | **cron** | Job `flight-search`, schedule `*/5 * * * *`, `catchUp: true`, command `sh /app/refresh.sh` (`lib/runtime.ts`) |
| `inbash store set flights search:v2:LHR-JFK-2026-12-20:GBP --ttl 300 < final.json` and `recent` | **store** | Namespace `flights`; the page reads the key with `store.entry` / `store.watch` and accepts only `v: 2` values (`lib/guest-result.ts`) |
| `inbash fetch "$FLYAUX_ORIGIN/api/search?..."` and `/api/fx` | **net** | Policy gateway; each request is an event in the ledger |

`refresh.sh` sets `FLYAUX_REFRESH=1` for each re-run so a refresh does not reorder the recent-search list the visitor built.

## The `inbash store set` forms

The guest CLI (`images/alpine/inbash`) takes the value as an argument or, when the argument is omitted, from stdin:

```sh
inbash store set <ns> <key> [value] [--ttl <seconds>]
inbash store set flights recent '[{"from":"LHR"}]'          # value as argument
inbash store set flights search:v2:LHR-JFK-2026-12-20:GBP --ttl 300 < final.json   # value from stdin
inbash store get flights recent                             # prints the bare value
```

The value is stored as JSON if it parses, otherwise as a string; `set` prints nothing. `get` prints the bare value, not the entry: a string as is, anything else as compact JSON, then a newline; exit 1 if the key is missing. `list` prints the entries (`key`, `value`, `rev`, `updatedAt`, `expiresAt`) as a JSON array. `search.sh` writes the result from stdin (one argv string is capped at 128 KiB in the guest) and `recent` as an argument. Requests and replies are limited to 8 MiB.

The result carries `v: 2` and the key carries `v2`. A stored value of any other shape is a cache miss for the page, which re-runs `search.sh`; bump the version in `reconcile.jq`, `search.sh` and `lib/guest-result.ts` together.

## Testing on a host

The scripts run under busybox `sh` on any machine with `jq`, a `sqlite3` CLI and two shims on `PATH`: an `inbash` that maps `fetch` to `curl -sf` and `store` to files, and a `sqlite3` whose `readfile()` returns a BLOB like the real CLI. Start the app (`pnpm --filter flyaux build && pnpm --filter flyaux start`), then:

```sh
FLYAUX_ORIGIN=http://localhost:3000 FLYAUX_WORK=/tmp/flyaux busybox sh guest/search.sh lhr jfk 2026-12-20 gbp
# LHR-JFK 2026-12-20: 22 seller rows -> 8 flights, best GBP 486.17
busybox sh guest/refresh.sh
```

Exit status: `search.sh` returns 0 on success and 2 on bad arguments; `refresh.sh` returns the number of failed re-runs.
