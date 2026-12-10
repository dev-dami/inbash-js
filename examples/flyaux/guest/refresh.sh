#!/bin/sh
# refresh.sh: the cron job (`flight-search`, */5 * * * *, catchUp).
# Re-runs every recent search so cached results stay fresh while the tab is open.
# One failed search does not stop the others; the exit status is the number of failures.
# The job runs without FLYAUX_ORIGIN, so search.sh reads `inbash store get flights origin`:
# the page rewrites that key on every setup (boot or restore), so it is the origin of
# the last page that set the machine up.
set -u
here=$(dirname "$0")
recent=$(inbash store get flights recent 2>/dev/null || echo '[]')
fail=0
for q in $(printf '%s' "$recent" | jq -r '.[] | "\(.from),\(.to),\(.date),\(.cur)"'); do
  IFS=, read -r from to date cur <<EOF
$q
EOF
  FLYAUX_REFRESH=1 sh "$here/search.sh" "$from" "$to" "$date" "$cur" || fail=$((fail + 1))
done
[ "$(printf '%s' "$recent" | jq length)" -gt 0 ] || echo "refresh.sh: no recent searches"
exit "$fail"
