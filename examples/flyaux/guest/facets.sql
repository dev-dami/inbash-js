-- facets.sql: cheapest converted price per stops group, carrier, seller and
-- departure band, for the filter rail. Reads the reconciled result file named by
-- readfile(); search.sh rewrites the path to its work dir. readfile() returns a
-- BLOB, and SQLite >= 3.45 reads a BLOB as JSONB, so cast to text first.
-- sqlite3 CLI (readfile) + JSON1 (json_each, json_group_object). Prints one JSON object.
with r as (
  select value as v from json_each(cast(readfile('/tmp/flyaux/result.json') as text), '$.results')
),
offer as (
  select
    json_extract(r.v, '$.carrier') as carrier,
    min(json_extract(r.v, '$.stops'), 2) as stops,
    json_extract(r.v, '$.band') as band,
    json_extract(e.value, '$.provider') as seller,
    json_extract(e.value, '$.converted') as price
  from r, json_each(r.v, '$.offers') as e
)
select json_object(
  'stops',    (select json_group_object(stops, p)   from (select stops, min(price) as p from offer group by stops)),
  'carriers', (select json_group_object(carrier, p) from (select carrier, min(price) as p from offer group by carrier)),
  'sellers',  (select json_group_object(seller, p)  from (select seller, min(price) as p from offer group by seller)),
  'bands',    (select json_group_object(band, p)    from (select band, min(price) as p from offer group by band))
);
