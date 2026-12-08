import { Cron as Croner } from "croner";
import type { Cron } from "./types.js";

export const DEFAULT_TIME_ZONE = "UTC";

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const YEAR_MS = 365 * 24 * 60 * MINUTE_MS;

/** Where `computeShortestInterval()` and `isIntervalAtLeast()` look for runs. */
export type IntervalOptions = {
  /** When to start looking. Defaults to now. */
  from?: Date | undefined;
  /** How far past `from` to look, in milliseconds. Defaults to a year. */
  horizonMs?: number | undefined;
};

const constructCron = ({ expression, timeZone = DEFAULT_TIME_ZONE }: Cron) =>
  new Croner(expression, {
    mode: "5-part",
    timezone: timeZone,
    fixedTimeRule: "no-wildcard",
    paused: true,
  });

export const computeNextRun = (cron: Cron, after: Date) =>
  constructCron(cron).nextRun(after) ?? undefined;

const constructOffsetReader = (timeZone = DEFAULT_TIME_ZONE) => {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    timeZoneName: "longOffset",
  });

  return (date: Date) =>
    format.formatToParts(date).find(({ type }) => type === "timeZoneName")
      ?.value;
};

const computeShortestWithin = (job: Croner, first: Date, last: Date) => {
  let shortest = Infinity;
  let run = first;
  let next = job.nextRun(run);
  while (next && next <= last) {
    shortest = Math.min(shortest, next.getTime() - run.getTime());
    run = next;
    next = job.nextRun(run);
  }

  return shortest;
};

/**
 * Finds the shortest gap between runs, stopping early once `isShortEnough` holds for it. Every day's runs share one
 * time of day pattern, so only days a time zone shift or the horizon reshapes are walked run by run.
 */
const scanShortestGap = (
  cron: Cron,
  { from = new Date(), horizonMs = YEAR_MS }: IntervalOptions,
  isShortEnough: (gap: number) => boolean,
) => {
  const job = constructCron(cron);
  const midnight = constructCron({ ...cron, expression: "0 0 * * *" });
  const readOffset = constructOffsetReader(cron.timeZone);
  const until = new Date(from.getTime() + horizonMs);
  let shortest = Infinity;
  let ordinary: number | undefined;
  let previous: Date | undefined;
  let first = job.nextRun(from);
  while (first && first <= until && !isShortEnough(shortest)) {
    const dayEnd = midnight.nextRun(first) ?? until;
    const [dayLast = first] = job.previousRuns(
      1,
      new Date(dayEnd.getTime() - SECOND_MS),
    );
    const isTruncated = dayLast > until;
    const last = isTruncated ? until : dayLast;
    const isOrdinary =
      previous !== undefined &&
      !isTruncated &&
      readOffset(first) === readOffset(dayLast);
    if (previous) {
      shortest = Math.min(shortest, first.getTime() - previous.getTime());
    }

    if (!isOrdinary || ordinary === undefined) {
      const within = computeShortestWithin(job, first, last);
      if (isOrdinary) ordinary = within;
      shortest = Math.min(shortest, within);
    } else {
      shortest = Math.min(shortest, ordinary);
    }

    previous = last;
    first = job.nextRun(last);
  }

  return shortest === Infinity ? undefined : shortest;
};

/**
 * Computes the shortest gap between consecutive runs of a cron, reading it in its time zone across daylight saving
 * changes. Use it to refuse schedules that would run more often than an agent allows.
 *
 * @param cron The cron expression and its time zone.
 * @param options When to start looking and how far ahead, which default to now and a year.
 * @returns The shortest gap in milliseconds, or undefined if the cron runs at most once in that span.
 * @throws {Error} If the expression or time zone is invalid.
 */
export const computeShortestInterval = (
  cron: Cron,
  options: IntervalOptions = {},
) => scanShortestGap(cron, options, (gap) => gap <= MINUTE_MS);

/**
 * Checks that no two consecutive runs of a cron are closer than `minimumMs`, such as in `onProposal` before accepting a schedule.
 *
 * @param cron The cron expression and its time zone.
 * @param minimumMs The shortest gap allowed between runs, in milliseconds.
 * @param options When to start looking and how far ahead, which default to now and a year.
 * @returns Whether every gap in that span is at least `minimumMs`.
 * @throws {Error} If the expression or time zone is invalid.
 */
export const isIntervalAtLeast = (
  cron: Cron,
  minimumMs: number,
  options: IntervalOptions = {},
) => {
  const shortest = scanShortestGap(cron, options, (gap) => gap < minimumMs);

  return shortest === undefined || shortest >= minimumMs;
};
