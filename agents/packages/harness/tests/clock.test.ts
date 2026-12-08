import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import type { Budget } from "../src/clock/types.js";
import {
  budgetFor,
  isOverdue,
  startClock,
  timeIsUp,
} from "../src/clock/utils.js";

const TIMES = { targetMs: 10 * 60_000, ceilingMs: 20 * 60_000 };

const BUDGET: Budget = { ...TIMES, maxCents: 50, pricedAt: "gpt-6-luna" };

describe("a budget scaled to a task's model", () => {
  it("keeps its cost ceiling on the model it was written for, with a grace of 15 cents on gpt-6-luna", () => {
    expect(budgetFor(BUDGET, "gpt-6-luna")).toEqual({
      ...TIMES,
      maxCents: 50,
      graceCents: 15,
    });
  });

  it("scales its cost ceiling and its grace by the model's prices, and leaves its times", () => {
    expect(budgetFor(BUDGET, "gpt-6.1-sol")).toEqual({
      ...TIMES,
      maxCents: 1000,
      graceCents: 300,
    });

    expect(budgetFor(BUDGET, "claude-fable-5-2")).toEqual({
      ...TIMES,
      maxCents: 4000,
      graceCents: 1200,
    });

    expect(
      budgetFor({ ...BUDGET, pricedAt: "claude-opus-5-5" }, "gpt-6.1-sol"),
    ).toEqual({ ...TIMES, maxCents: 25, graceCents: 300 });
  });

  it("refuses a model with no prices", () => {
    expect(() => budgetFor(BUDGET, "gemini-pro-latest")).toThrow(
      "Model gemini-pro-latest is not currently supported",
    );
  });

  it("starts a clock that is out of money at the scaled ceiling, and overdue only past the scaled grace", () => {
    const clock = startClock(
      BUDGET,
      new MockLanguageModelV4({ modelId: "claude-opus-5-5" }),
    );

    expect(clock).toMatchObject({
      ...TIMES,
      maxCents: 2000,
      graceCents: 600,
      spentCents: 0,
      pausedMs: 0,
    });

    clock.spentCents = 1999;

    expect(timeIsUp(clock)).toBe(false);

    clock.spentCents = 2599;

    expect(timeIsUp(clock)).toBe(true);
    expect(isOverdue(clock)).toBe(false);

    clock.spentCents = 2600;

    expect(isOverdue(clock)).toBe(true);
  });
});
