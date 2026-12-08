import { sandboxCostCents } from "@agentjam/lib-costs";
import { budgetFor } from "@agentjam/lib-harness";
import { describe, expect, it } from "vitest";
import {
  FULL_TEST_BUDGET,
  MERGED_CHANGES_BUDGET,
} from "../src/blackbox/constants.js";
import { MONITOR_BUDGET } from "../src/monitors/constants.js";
import { RETEST_BUDGET } from "../src/retests/constants.js";
import {
  LOCKDOWN_TIMEOUT_MS,
  PREFLIGHT_TIMEOUT_MS,
  SANDBOX_MEMORY_MIB,
  SANDBOX_TIMEOUT_MS,
  SANDBOX_VCPUS,
} from "../src/sandbox/constants.js";
import type { SandboxBudget } from "../src/sandbox/types.js";
import { WHITE_BOX_BUDGET } from "../src/whitebox/constants.js";

const UNATTENDED: [string, SandboxBudget][] = [
  ["a retest", RETEST_BUDGET],
  ["a monitoring run", MONITOR_BUDGET],
];

const CEILINGS = [
  {
    name: "a full Black Box test",
    budget: FULL_TEST_BUDGET,
    model: "gpt-6.2-sol",
    cents: 2000,
  },
  {
    name: "a full Black Box test",
    budget: FULL_TEST_BUDGET,
    model: "gpt-6.1-sol",
    cents: 2000,
  },
  {
    name: "a full Black Box test",
    budget: FULL_TEST_BUDGET,
    model: "gpt-6.1-terra",
    cents: 1000,
  },
  {
    name: "a full Black Box test",
    budget: FULL_TEST_BUDGET,
    model: "claude-fable-5-2",
    cents: 8000,
  },
  {
    name: "a test of merged changes",
    budget: MERGED_CHANGES_BUDGET,
    model: "gpt-6.2-sol",
    cents: 1000,
  },
  {
    name: "a test of merged changes",
    budget: MERGED_CHANGES_BUDGET,
    model: "gpt-6-luna",
    cents: 50,
  },
  {
    name: "a test of merged changes",
    budget: MERGED_CHANGES_BUDGET,
    model: "claude-opus-5-5",
    cents: 2000,
  },
  {
    name: "a White-Box review",
    budget: WHITE_BOX_BUDGET,
    model: "gpt-6.2-sol",
    cents: 1500,
  },
  {
    name: "a White-Box review",
    budget: WHITE_BOX_BUDGET,
    model: "gpt-6-luna",
    cents: 75,
  },
  {
    name: "a White-Box review",
    budget: WHITE_BOX_BUDGET,
    model: "gpt-6.2-astra",
    cents: 6000,
  },
] as const;

const SETUP_MS = LOCKDOWN_TIMEOUT_MS + PREFLIGHT_TIMEOUT_MS;

describe("the cost ceiling of a task that runs a model", () => {
  it.each(CEILINGS)(
    "holds $name to $cents cents on $model, in the time it has on any model",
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

describe("the budget of a task that runs no model", () => {
  it.each(UNATTENDED)(
    "holds %s to a target, a ceiling and a cost its sandbox can't exceed",
    (_name, budget) => {
      const longestSeconds = (budget.ceilingMs + SETUP_MS) / 1000;

      expect(budget.targetMs).toBeLessThan(budget.ceilingMs);
      expect(budget.ceilingMs + SETUP_MS).toBeLessThan(SANDBOX_TIMEOUT_MS);

      expect(
        sandboxCostCents(
          longestSeconds,
          SANDBOX_VCPUS,
          SANDBOX_MEMORY_MIB / 1024,
        ),
      ).toBeLessThanOrEqual(budget.maxCents);
    },
  );
});
