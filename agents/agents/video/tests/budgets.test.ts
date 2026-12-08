import { budgetFor } from "@agentjam/lib-harness";
import { describe, expect, it } from "vitest";
import { editBudget } from "../src/studio/utils.js";

const CEILINGS = [
  { model: "claude-opus-5-5", cents: 2500 },
  { model: "gpt-6.1-sol", cents: 1250 },
  { model: "claude-fable-5-2", cents: 5000 },
] as const;

describe("an edit's cost ceiling", () => {
  it.each(CEILINGS)(
    "is $cents cents on $model, in the time it has on any model",
    ({ model, cents }) => {
      const budget = editBudget(180);
      const { targetMs, ceilingMs, maxCents } = budgetFor(budget, model);

      expect(maxCents).toBeCloseTo(cents, 6);

      expect({ targetMs, ceilingMs }).toEqual({
        targetMs: budget.targetMs,
        ceilingMs: budget.ceilingMs,
      });
    },
  );
});
