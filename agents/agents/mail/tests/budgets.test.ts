import { budgetFor } from "@agentjam/lib-harness";
import { describe, expect, it } from "vitest";
import { EXTRACT_BUDGET } from "../src/extract/constants.js";

const CEILINGS = [
  { model: "gpt-6.1-sol", cents: 200 },
  { model: "gpt-6-luna", cents: 10 },
  { model: "claude-opus-5-5", cents: 400 },
  { model: "claude-fable-5-2", cents: 800 },
] as const;

describe("an extraction's cost ceiling", () => {
  it.each(CEILINGS)(
    "is $cents cents on $model, in the time it has on any model",
    ({ model, cents }) => {
      const { targetMs, ceilingMs, maxCents } = budgetFor(
        EXTRACT_BUDGET,
        model,
      );

      expect(maxCents).toBeCloseTo(cents, 6);

      expect({ targetMs, ceilingMs }).toEqual({
        targetMs: EXTRACT_BUDGET.targetMs,
        ceilingMs: EXTRACT_BUDGET.ceilingMs,
      });
    },
  );
});
