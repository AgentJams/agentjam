import {
  constructMeteredPrice,
  constructModelRates,
  constructSandboxRate,
} from "@agentjam/lib-costs";
import { DEFAULT_MODEL } from "../model/constants.js";
import {
  CARTESIA_COST_CENTS_PER_THOUSAND_CHARACTERS,
  ELEVENLABS_COST_CENTS_PER_THOUSAND_CHARACTERS,
} from "../narration/constants.js";
import { SANDBOX_MEMORY_MIB, SANDBOX_VCPUS } from "../sandbox/constants.js";

export const AGENT_NAME = "video";
export const EXPLAINER_SKILL = "explainer-video";
export const MAKE_SKILL = "make-video";

export const HOLD_CENTS = 50;

const SKILL_PRICE_TERMS = {
  holdCents: HOLD_CENTS,
  rates: [
    ...constructModelRates(DEFAULT_MODEL),
    constructSandboxRate(SANDBOX_VCPUS, SANDBOX_MEMORY_MIB / 1024),
    {
      item: "Cartesia narration",
      unit: "1K characters",
      cents: CARTESIA_COST_CENTS_PER_THOUSAND_CHARACTERS,
    },
    {
      item: "ElevenLabs narration",
      unit: "1K characters",
      cents: ELEVENLABS_COST_CENTS_PER_THOUSAND_CHARACTERS,
    },
  ],
  note:
    "Raw model, sandbox and speech synthesis cost, with no markup. The rates are the default model's, " +
    "and other models bill at their own token prices.",
};

export const EXPLAINER_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 800, high: 2000 },
});

export const MAKE_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 300, high: 1500 },
});

export const MAX_TOPIC_CHARS = 2000;
export const MIN_DURATION_SECONDS = 30;
export const DEFAULT_DURATION_SECONDS = 90;
export const MAX_DURATION_SECONDS = 180;
