import {
  constructMeteredPrice,
  constructModelRates,
  constructSandboxRate,
} from "@agentjam/lib-costs";
import { DEFAULT_MODEL, type SupportedModel } from "@agentjam/lib-models";
import { SANDBOX_MEMORY_MIB, SANDBOX_VCPUS } from "../sandbox/constants.js";

export const AGENT_NAME = "security";

export const BLACK_BOX_SKILL_NAME = "Black Box Test";

export const MERGED_PR_SKILL_NAME = "Test Merged Pull Requests";

export const LOGIN_CHECK_MODEL: SupportedModel = "gpt-6-luna";

export const RETEST_SKILL_NAME = "Retest";

export const WHITE_BOX_SKILL_NAME = "White-Box Review";

export const MONITOR_SKILL_NAME = "Attack Surface Monitor";

export const HOLD_CENTS = 50;

const SKILL_PRICE_TERMS = {
  holdCents: HOLD_CENTS,
  rates: [
    ...constructModelRates(DEFAULT_MODEL),
    constructSandboxRate(SANDBOX_VCPUS, SANDBOX_MEMORY_MIB / 1024),
  ],
  note:
    "Raw model and sandbox cost, plus what any coder agent task charges, with no markup. The rates " +
    "are the default model's, and other models bill at their own token prices.",
};

export const BLACK_BOX_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 500, high: 1500 },
});

export const RETEST_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 100, high: 500 },
});

export const MONITOR_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 10, high: 100 },
});

export const MERGED_PR_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 100, high: 500 },
});

export const WHITE_BOX_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 100, high: 500 },
});
