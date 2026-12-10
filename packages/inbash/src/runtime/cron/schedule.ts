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
}

export function parseSchedule(schedule: string, tz?: string | null): Schedule {
  const text = schedule.trim();
  const every = EVERY.exec(text);
  if (every) {
    const ms = Number(every[1]) * UNIT[every[2] as keyof typeof UNIT];
    if (ms < MIN_EVERY_MS) throw new ScheduleError(`@every must be at least 10s: ${schedule}`);
    return { next: (from) => (Math.floor(from / ms) + 1) * ms };
  }
  const nickname = text.startsWith("@");
  if (!nickname && text.split(/\s+/).length !== 5) throw new ScheduleError(`expected 5-field cron: ${schedule}`);
  let cron: Cron;
  try {
    cron = new Cron(text, { paused: true, timezone: tz ?? "UTC", ...(nickname ? {} : { mode: "5-part" as const }) });
  } catch (error) {
    throw new ScheduleError(`bad cron ${schedule}: ${(error as Error).message}`);
  }
  return { next: (from) => cron.nextRun(new Date(from))?.getTime() ?? null };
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

/** Bound on enumerated fires in one window, so a month-long gap stays cheap. */
const SCAN_LIMIT = 100_000;

/**
 * Fires in [from, to] (inclusive): total count plus the last `keep` of them, oldest first.
 * `from` itself counts when it is a fire time (it is a stored next_run).
 */
export function firesIn(schedule: Schedule, from: number, to: number, keep: number): { readonly count: number; readonly first: number | null; readonly last: readonly number[] } {
  let count = 0;
  let first: number | null = null;
  const last: number[] = [];
  let next: number | null = schedule.next(from - 1);
  while (next !== null && next <= to && count < SCAN_LIMIT) {
    count++;
    first ??= next;
    if (keep > 0) {
      last.push(next);
      if (last.length > keep) last.shift();
    }
    next = schedule.next(next);
  }
  return { count, first, last };
}
