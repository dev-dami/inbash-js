#!/bin/sh
# search.sh FROM TO DATE [CURRENCY]
#
# Runs inside the Inbash guest (Alpine i386: busybox sh, jq, sqlite3). Not node:
# node in an emulated i386 guest costs seconds to start and tens of MB of RAM.
#
#   1. inbash fetch    Flyaux's own /api/search and /api/fx, through the host
#                      policy gateway (the guest has no NIC and no TLS)
#   2. jq              dedup by (carrier, flight, dep), convert currency, sort
#   3. sqlite3         facet aggregates for the filter rail
#   4. inbash store    write the result (TTL 300 s) and the recent-search list
#
# Prints one summary line. Exit 0 ok, 2 usage, other non-zero = a failed step.
set -eu

here=$(dirname "$0")
die() { echo "search.sh: $*" >&2; exit 2; }

from=$(printf %s "${1-}" | tr a-z A-Z)
to=$(printf %s "${2-}" | tr a-z A-Z)
date=${3-}
cur=$(printf %s "${4:-GBP}" | tr a-z A-Z)
case $from in [A-Z][A-Z][A-Z]) ;; *) die "usage: search.sh FROM TO DATE [CURRENCY]";; esac
case $to in [A-Z][A-Z][A-Z]) ;; *) die "TO must be a 3-letter IATA code";; esac
case $cur in [A-Z][A-Z][A-Z]) ;; *) die "CURRENCY must be a 3-letter code";; esac
case $date in [0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]) ;; *) die "DATE must be YYYY-MM-DD";; esac

# The gateway needs an absolute URL. B2 passes the page origin in the env;
# otherwise it is read from the store, where the page writes it at boot.
origin=${FLYAUX_ORIGIN:-$(inbash store get flyaux origin)}
ns=flyaux
key="search:$from-$to-$date:$cur"
work=${FLYAUX_WORK:-/tmp/flyaux}
mkdir -p "$work"

inbash fetch "$origin/api/search?from=$from&to=$to&date=$date" > "$work/search.json"
inbash fetch "$origin/api/fx" > "$work/fx.json"

jq -c --argjson fx "$(cat "$work/fx.json")" --arg cur "$cur" -f "$here/reconcile.jq" "$work/search.json" > "$work/result.json"

facets=$(sed "s|/tmp/flyaux/|$work/|" "$here/facets.sql" | sqlite3 :memory:)
jq -c --argjson facets "$facets" '. + {facets: $facets}' "$work/result.json" > "$work/final.json"

inbash store set "$ns" "$key" "$(cat "$work/final.json")" --ttl 300

# Recent searches: newest first, unique, at most 8. Read by refresh.sh, which
# sets FLYAUX_REFRESH=1 so a refresh does not reorder what the person searched.
if [ "${FLYAUX_REFRESH-}" != 1 ]; then
  recent=$(inbash store get "$ns" recent 2>/dev/null || echo '[]')
  recent=$(printf '%s' "$recent" | jq -c --arg f "$from" --arg t "$to" --arg d "$date" --arg c "$cur" \
    '[{from: $f, to: $t, date: $d, cur: $c}] + map(select(. != {from: $f, to: $t, date: $d, cur: $c})) | .[:8]')
  inbash store set "$ns" recent "$recent"
fi

jq -r '"\(.query.from)-\(.query.to) \(.query.date): \(.rawRows) seller rows -> \(.count) flights, best \(.currency) \(.results[0].converted // "none")"' "$work/final.json"
