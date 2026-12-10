// node --test lib/guest-result.test.ts  (node strips the types)
import { test } from "node:test";
import assert from "node:assert/strict";
import { RESULT_V, asGuest, searchKey } from "./guest-result.ts";

const entry = (value: unknown) => ({ key: "k", value, rev: 1, updatedAt: 0, expiresAt: null }) as never;
const good = { v: RESULT_V, results: [], order: { cheapest: [], fastest: [], earliest: [] }, facets: {}, guest: { ms: {} } };

test("the key carries the schema version", () => {
  assert.equal(searchKey({ from: "LOS", to: "LHR", date: "2026-12-20", currency: "GBP" }), "search:v2:LOS-LHR-2026-12-20:GBP");
});

test("a current-version result passes", () => {
  assert.equal(asGuest(entry(good))?.value, good);
});

test("old-shaped, other-version or non-object values are a miss, never a throw", () => {
  const { v: _v, ...unversioned } = good;
  for (const value of [unversioned, { ...good, v: 1 }, "x", null, 3, [], { v: RESULT_V }, { ...good, results: "no" }]) {
    assert.equal(asGuest(entry(value)), undefined, JSON.stringify(value));
  }
  assert.equal(asGuest(undefined), undefined);
});
