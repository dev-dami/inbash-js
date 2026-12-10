import { describe, expect, it } from "vitest";
import { catchUpCount, nextFires } from "../../src/runtime/cron.ts";

const at = (iso: string): number => Date.parse(iso);

describe("nextFires", () => {
  it("gives */5 slots strictly after from (UTC)", () => {
    expect(nextFires("*/5 * * * *", at("2026-01-01T00:05:00Z"), 3)).toEqual([
      at("2026-01-01T00:10:00Z"),
      at("2026-01-01T00:15:00Z"),
      at("2026-01-01T00:20:00Z"),
    ]);
    expect(nextFires("*/5 * * * *", at("2026-01-01T00:04:59.999Z"), 1)).toEqual([at("2026-01-01T00:05:00Z")]);
  });

  it("follows a timezone across DST", () => {
    // New York switches to EDT on 2026-03-08: 09:00 local moves from 14:00Z to 13:00Z.
    expect(nextFires("0 9 * * *", at("2026-03-07T12:00:00Z"), 2, "America/New_York")).toEqual([
      at("2026-03-07T14:00:00Z"),
      at("2026-03-08T13:00:00Z"),
    ]);
  });

  it("supports @every for while-open loops (min 10s)", () => {
    expect(nextFires("@every 30s", 1_000, 2)).toEqual([30_000, 60_000]);
    expect(() => nextFires("@every 5s", 0, 1)).toThrow(/10s/);
  });

  it("rejects non 5-field patterns", () => {
    expect(() => nextFires("* * * * * *", 0, 1)).toThrow();
    expect(() => nextFires("nope", 0, 1)).toThrow();
  });
});

describe("catchUpCount", () => {
  it("maps policy to runs", () => {
    expect(catchUpCount(false, 12)).toBe(0);
    expect(catchUpCount(true, 12)).toBe(1);
    expect(catchUpCount(true, 0)).toBe(0);
    expect(catchUpCount({ max: 3 }, 12)).toBe(3);
    expect(catchUpCount({ max: 3 }, 2)).toBe(2);
  });
});
