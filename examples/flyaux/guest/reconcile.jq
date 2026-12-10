# reconcile.jq: SearchResponse in, one reconciled result out.
#   jq -c --argjson fx "$fx" --arg cur GBP -f reconcile.jq < search.json
# 1. convert every seller row to $cur with $fx.rates (units per 1 USD)
# 2. dedup by (carrier, flight, dep): one row per real flight, cheapest seller wins,
#    every seller's offer kept under .offers (a seller repeating a row counts once)
# 3. sort by converted price, then duration; also emit the fastest and earliest
#    orderings as index lists, so the page never re-sorts
# Each row also carries its departure band, for the filter rail.
def band: (.dep[11:13] | tonumber) as $h
  | if $h >= 5 and $h < 12 then "morning" elif $h >= 12 and $h < 18 then "afternoon"
    elif $h >= 18 and $h < 22 then "evening" else "night" end;
($fx.rates) as $r
| if ($r[$cur] // null) == null then error("unknown currency \($cur)") else . end
| .query as $q
| .providers as $providers
| (.fares | length) as $raw
| ([.fares[].price.currency] | unique | length) as $currencies
| [ .fares[]
    | . + { converted: (((.price.amount / $r[.price.currency]) * $r[$cur] * 100 | round) / 100), band: band } ]
| group_by([.carrier, .flight, .dep])
| map(
    (sort_by(.converted)) as $g
    | $g[0]
    + { offers: ($g | map({provider, price, converted}) | unique_by(.provider) | sort_by(.converted)) }
  )
| sort_by(.converted, .durationMin)
| . as $rows
| {
    v: 2,
    sample: true,
    query: $q,
    currency: $cur,
    fxAsOf: $fx.asOf,
    rawRows: $raw,
    currencies: $currencies,
    count: length,
    providers: $providers,
    results: .,
    order: {
      cheapest: [range(0; length)],
      fastest: ([range(0; length)] | sort_by($rows[.].durationMin, $rows[.].converted)),
      earliest: ([range(0; length)] | sort_by($rows[.].dep, $rows[.].converted))
    }
  }
