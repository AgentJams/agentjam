import { budgetFor } from "@agentjam/lib-harness";
import { describe, expect, it } from "vitest";
import { MONITOR_BUDGET } from "../src/monitors/constants.js";
import { RESEARCH_BUDGET } from "../src/research/constants.js";

const CEILINGS = [
  {
    name: "a research task",
    budget: RESEARCH_BUDGET,
    model: "gpt-6-luna",
    cents: 55,
  },
  {
    name: "a research task",
    budget: RESEARCH_BUDGET,
    model: "claude-haiku-5-5",
    cents: 55,
  },
  {
    name: "a research task",
    budget: RESEARCH_BUDGET,
    model: "gpt-6.1-sol",
    cents: 1100,
  },
  {
    name: "a research task",
    budget: RESEARCH_BUDGET,
    model: "claude-fable-5-2",
    cents: 4400,
  },
  {
    name: "a monitor's run",
    budget: MONITOR_BUDGET,
    model: "gpt-6-luna",
    cents: 30,
  },
  {
    name: "a monitor's run",
    budget: MONITOR_BUDGET,
    model: "claude-haiku-5-5",
    cents: 30,
  },
  {
    name: "a monitor's run",
    budget: MONITOR_BUDGET,
    model: "gpt-6.1-sol",
    cents: 600,
  },
  {
    name: "a monitor's run",
    budget: MONITOR_BUDGET,
    model: "claude-fable-5-2",
    cents: 2400,
  },
] as const;

describe("the cost ceilings", () => {
  it.each(CEILINGS)(
    "hold $name to $cents cents on $model, in the time it has on any model",
    ({ budget, model, cents }) => {
      const { targetMs, ceilingMs, maxCents } = budgetFor(budget, model);

      expect(maxCents).toBeCloseTo(cents, 6);

      expect({ targetMs, ceilingMs }).toEqual({
        targetMs: budget.targetMs,
        ceilingMs: budget.ceilingMs,
      });
    },
  );
});
