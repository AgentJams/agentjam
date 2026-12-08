import { budgetFor } from "@agentjam/lib-harness";
import type { Agent } from "@agentjam/sdk";
import { describe, expect, it, vi } from "vitest";
import { RESEARCH_AGENT_NAME } from "../src/research/constants.js";
import { ResearchServices } from "../src/research/services.js";
import { SELECTION_BUDGET } from "../src/selection/constants.js";

const CEILINGS = [
  {
    name: "a prospect selection",
    budget: SELECTION_BUDGET,
    model: "gpt-6-luna",
    cents: 40,
  },
  {
    name: "a prospect selection",
    budget: SELECTION_BUDGET,
    model: "claude-haiku-5-5",
    cents: 40,
  },
  {
    name: "a prospect selection",
    budget: SELECTION_BUDGET,
    model: "gpt-6.1-sol",
    cents: 800,
  },
  {
    name: "a prospect selection",
    budget: SELECTION_BUDGET,
    model: "claude-fable-5-2",
    cents: 3200,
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

const RESEARCH_CAPS = [
  { model: "gpt-6-luna", cents: 300 },
  { model: "claude-haiku-5-5", cents: 300 },
  { model: "gpt-6.1-sol", cents: 6000 },
  { model: "claude-opus-5-5", cents: 12_000 },
  { model: "claude-fable-5-2", cents: 24_000 },
] as const;

describe("a Deep Research task's price cap", () => {
  it.each(RESEARCH_CAPS)(
    "is $cents cents when it researches on $model",
    async ({ model, cents }) => {
      const propose = vi.fn(async () => ({ result: async () => [] }));

      await ResearchServices.research(
        { propose } as unknown as Agent,
        "Read Acme's pricing page",
        { model, signal: new AbortController().signal },
      );

      expect(propose).toHaveBeenCalledWith(
        RESEARCH_AGENT_NAME,
        "Read Acme's pricing page",
        expect.objectContaining({ input: { model }, maxPriceCents: cents }),
      );
    },
  );
});
