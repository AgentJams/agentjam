import { budgetFor } from "@agentjam/lib-harness";
import { describe, expect, it } from "vitest";
import { CLASSIFICATION_BUDGET } from "../src/backlog/constants.js";
import { EVIDENCE_BUDGET } from "../src/investigation/constants.js";
import { POSTMORTEM_BUDGET } from "../src/postmortems/constants.js";

const CEILINGS = [
  {
    name: "an investigation's evidence",
    budget: EVIDENCE_BUDGET,
    model: "gpt-6-luna",
    cents: 150,
  },
  {
    name: "an investigation's evidence",
    budget: EVIDENCE_BUDGET,
    model: "claude-haiku-5-5",
    cents: 150,
  },
  {
    name: "an investigation's evidence",
    budget: EVIDENCE_BUDGET,
    model: "gpt-6.1-sol",
    cents: 3000,
  },
  {
    name: "an investigation's evidence",
    budget: EVIDENCE_BUDGET,
    model: "claude-fable-5-2",
    cents: 12_000,
  },
  {
    name: "a backlog classification",
    budget: CLASSIFICATION_BUDGET,
    model: "gpt-6-luna",
    cents: 60,
  },
  {
    name: "a backlog classification",
    budget: CLASSIFICATION_BUDGET,
    model: "gpt-6.1-sol",
    cents: 1200,
  },
  {
    name: "a backlog classification",
    budget: CLASSIFICATION_BUDGET,
    model: "claude-opus-5-5",
    cents: 2400,
  },
  {
    name: "a postmortem",
    budget: POSTMORTEM_BUDGET,
    model: "gpt-6-luna",
    cents: 100,
  },
  {
    name: "a postmortem",
    budget: POSTMORTEM_BUDGET,
    model: "gpt-6.1-terra",
    cents: 1000,
  },
  {
    name: "a postmortem",
    budget: POSTMORTEM_BUDGET,
    model: "gpt-6.2-astra",
    cents: 8000,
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
