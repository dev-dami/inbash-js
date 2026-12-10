# reconcile.jq: SearchResponse in, one reconciled result out.
#   jq -c --argjson fx "$fx" --arg cur GBP -f reconcile.jq < search.json
# 1. convert every seller row to $cur with $fx.rates (units per 1 USD)
# 2. dedup by (carrier, flight, dep): one row per real flight, cheapest seller wins,
#    every seller's offer kept under .offers (a seller repeating a row counts once)
# 3. sort by converted price, then duration
($fx.rates) as $r
| if ($r[$cur] // null) == null then error("unknown currency \($cur)") else . end
| .query as $q
| (.fares | length) as $raw
| [ .fares[]
    | . + { converted: (((.price.amount / $r[.price.currency]) * $r[$cur] * 100 | round) / 100) } ]
| group_by([.carrier, .flight, .dep])
| map(
    (sort_by(.converted)) as $g
    | $g[0]
    + { offers: ($g | map({provider, price, converted}) | unique_by(.provider) | sort_by(.converted)) }
  )
| sort_by(.converted, .durationMin)
| {
    sample: true,
    query: $q,
    currency: $cur,
    fxAsOf: $fx.asOf,
    rawRows: $raw,
    count: length,
    results: .
  }
