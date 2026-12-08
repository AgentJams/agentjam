import { Cron as Croner } from "croner";
import { describe, expect, it } from "vitest";
import type { Cron } from "../src/index.js";
import { computeShortestInterval, isIntervalAtLeast } from "../src/index.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const from = new Date("2026-01-01T00:00:00Z");

const computeShortestByWalking = (
  { expression, timeZone = "UTC" }: Cron,
  start: Date,
  horizonMs: number,
) => {
  const job = new Croner(expression, {
    mode: "5-part",
    timezone: timeZone,
    fixedTimeRule: "no-wildcard",
    paused: true,
  });
  const until = start.getTime() + horizonMs;
  let shortest = Infinity;
  let previous = job.nextRun(start);
  let next = previous && job.nextRun(previous);
  while (previous && next && next.getTime() <= until) {
    shortest = Math.min(shortest, next.getTime() - previous.getTime());
    previous = next;
    next = job.nextRun(next);
  }

  return shortest === Infinity ? undefined : shortest;
};

describe("computeShortestInterval()", () => {
  it.each([
    ["*/5 * * * *", 5 * MINUTE_MS],
    ["0,2 * * * *", 2 * MINUTE_MS],
    ["0 9,17 * * 1-5", 8 * HOUR_MS],
    ["0,55 0,23 * * *", 5 * MINUTE_MS],
    ["0 9 1 * *", 28 * DAY_MS],
    ["@weekly", 7 * DAY_MS],
  ])("finds the shortest gap of %s over a year", (expression, expected) => {
    expect(computeShortestInterval({ expression }, { from })).toBe(expected);
  });

  it("reads the expression in its time zone, where daylight saving shortens a day", () => {
    const cron = { expression: "30 2 * * *", timeZone: "America/Los_Angeles" };

    expect(computeShortestInterval(cron, { from })).toBe(23.5 * HOUR_MS);
  });

  it.each([
    ["*/7 * * * *"],
    ["0 1,3 * * *"],
    ["30 1,2 * * *"],
    ["0 */5 * * *"],
    ["15 2 * * 0"],
    ["0,55 0,23 * * *"],
    ["0 9,23 * * *"],
  ])(
    "matches walking every run of %s across daylight saving changes",
    (expression) => {
      const cron = { expression, timeZone: "America/Los_Angeles" };
      const horizonMs = 6 * DAY_MS;

      for (const start of [
        new Date("2026-03-05T19:00:00Z"),
        new Date("2026-10-29T19:00:00Z"),
      ]) {
        expect(computeShortestInterval(cron, { from: start, horizonMs })).toBe(
          computeShortestByWalking(cron, start, horizonMs),
        );
      }
    },
  );

  it("counts only the runs within the horizon", () => {
    const cron = { expression: "0 9 1 1,7 *" };

    expect(
      computeShortestInterval(cron, { from, horizonMs: 100 * DAY_MS }),
    ).toBe(undefined);
    expect(computeShortestInterval(cron, { from })).toBe(181 * DAY_MS);
  });

  it("returns undefined for a cron that runs at most once in the horizon", () => {
    expect(
      computeShortestInterval({ expression: "0 0 29 2 *" }, { from }),
    ).toBe(undefined);
  });
});

describe("isIntervalAtLeast()", () => {
  it("holds when every gap is at least the minimum", () => {
    expect(
      isIntervalAtLeast({ expression: "*/5 * * * *" }, 5 * MINUTE_MS, { from }),
    ).toBe(true);
  });

  it("fails once any gap is shorter than the minimum", () => {
    expect(
      isIntervalAtLeast({ expression: "*/5 * * * *" }, 6 * MINUTE_MS, { from }),
    ).toBe(false);
    expect(
      isIntervalAtLeast({ expression: "0,2 * * * *" }, 5 * MINUTE_MS, { from }),
    ).toBe(false);
  });

  it("holds for a cron that runs at most once in the horizon", () => {
    expect(
      isIntervalAtLeast({ expression: "0 0 29 2 *" }, DAY_MS, { from }),
    ).toBe(true);
  });
});
