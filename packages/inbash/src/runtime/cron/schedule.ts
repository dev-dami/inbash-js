/**
 * Schedule math for cron: next fire times and catch-up counts. Pure.
 * 5-field cron (and `@hourly`-style nicknames) via croner; `@every <n><s|m|h>`
 * is epoch-aligned so every tab computes the same slots.
 */
import { Cron } from "croner";
import type { CatchUp } from "../../core/controller.ts";

const EVERY = /^@every\s+(\d+)(s|m|h)$/;
const UNIT = { s: 1_000, m: 60_000, h: 3_600_000 } as const;
const MIN_EVERY_MS = 10_000;

export class ScheduleError extends Error {
  readonly code: "bad-schedule" = "bad-schedule";
  constructor(message: string) {
    super(message);
    this.name = "ScheduleError";
  }
}

/** A parsed schedule: `next(from)` is the first fire strictly after `from`, or null. */
export interface Schedule {
  readonly next: (from: number) => number | null;
  /** The last `n` fires at or before `to`, oldest first. */
  readonly prev: (to: number, n: number) => readonly number[];
  /** Exact fire count in [from, to] when it can be computed directly (`@every`). */
  readonly count?: (from: number, to: number) => number;
}

export function parseSchedule(schedule: string, tz?: string | null): Schedule {
  const text = schedule.trim();
  const every = EVERY.exec(text);
  if (every) {
    const ms = Number(every[1]) * UNIT[every[2] as keyof typeof UNIT];
    if (ms < MIN_EVERY_MS) throw new ScheduleError(`@every must be at least 10s: ${schedule}`);
    return {
      next: (from) => (Math.floor(from / ms) + 1) * ms,
      prev: (to, n) => {
        const latest = Math.floor(to / ms);
        const out: number[] = [];
        for (let k = Math.max(0, n - 1); k >= 0; k--) out.push((latest - k) * ms);
        return n > 0 ? out : [];
      },
      count: (from, to) => Math.max(0, Math.floor(to / ms) - Math.ceil(from / ms) + 1),
    };
  }
  const nickname = text.startsWith("@");
  if (!nickname && text.split(/\s+/).length !== 5) throw new ScheduleError(`expected 5-field cron: ${schedule}`);
  let cron: Cron;
  try {
    // utcOffset 0 skips Intl (about 10x faster per nextRun) for the common UTC case.
    const zone = tz === null || tz === undefined || tz === "UTC" ? { utcOffset: 0 } : { timezone: tz };
    cron = new Cron(text, { paused: true, ...zone, ...(nickname ? {} : { mode: "5-part" as const }) });
  } catch (error) {
    throw new ScheduleError(`bad cron ${schedule}: ${(error as Error).message}`);
  }
  return {
    next: (from) => cron.nextRun(new Date(from))?.getTime() ?? null,
    // previousRuns(n, ref) is strictly before ref; ask one extra and keep what is <= to.
    prev: (to, n) => (n > 0 ? cron.previousRuns(n + 1, new Date(to + 1)).map((d) => d.getTime()).filter((t) => t <= to).slice(0, n).reverse() : []),
  };
}

/** Next `count` fire times strictly after `from` (ms). */
export function nextFires(schedule: string, from: number, count: number, tz?: string): readonly number[] {
  const parsed = parseSchedule(schedule, tz);
  const out: number[] = [];
  let cursor = from;
  while (out.length < count) {
    const next = parsed.next(cursor);
    if (next === null) break;
    out.push(next);
    cursor = next;
  }
  return out;
}

/** How many of `missed` fires to run under a policy. */
export function catchUpCount(policy: CatchUp, missed: number): number {
  if (policy === false) return 0;
  if (policy === true) return Math.min(1, missed);
  return Math.min(Math.max(0, policy.max), missed);
}

/**
 * Fires enumerated one by one when a schedule cannot count directly (5-field cron):
 * about a week of every-minute fires, well under a second even with a named timezone.
 */
const SCAN_LIMIT = 10_000;

/**
 * Fires in [from, to] (inclusive): total count plus the last `keep` of them, oldest first.
 * `from` itself counts when it is a fire time (it is a stored next_run).
 * `first` and `last` are always exact (`last` is computed backwards from `to`).
 * `count` is exact for `@every` and for cron windows under SCAN_LIMIT fires; past that it is
 * extrapolated from the average gap of the enumerated fires (off by at most a DST hour's worth).
 */
export function firesIn(schedule: Schedule, from: number, to: number, keep: number): { readonly count: number; readonly first: number | null; readonly last: readonly number[] } {
  const first = schedule.next(from - 1);
  if (first === null || first > to) return { count: 0, first: null, last: [] };
  let count: number;
  if (schedule.count) count = schedule.count(from, to);
  else {
    count = 1;
    let cursor = first;
    for (let next = schedule.next(cursor); next !== null && next <= to; next = schedule.next(cursor)) {
      cursor = next;
      if (++count >= SCAN_LIMIT) {
        count += Math.floor((to - cursor) / ((cursor - first) / (count - 1)));
        break;
      }
    }
  }
  const last = keep > 0 ? schedule.prev(to, Math.min(keep, count)).filter((t) => t >= first) : [];
  return { count, first, last };
}
