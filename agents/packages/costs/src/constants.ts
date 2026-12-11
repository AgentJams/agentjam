import type { ModelCostMetadata } from "./types.js";

const OPENAI_LONG_CONTEXT_INPUT_TOKENS = 272_000;

const HAIKU_LONG_CONTEXT_INPUT_TOKENS = 100_000;

// INVARIANT: Anthropic bills the tokens a request writes to its prompt cache at 1.25 times the input price,
// and OpenAI at the input price, so every model lists what a cache write costs.
export const MODEL_COSTS = new Map<string, ModelCostMetadata>([
  [
    "gpt-6-luna",
    {
      inputPerMillionTokensCost: 0.1,
      cacheWriteInputPerMillionTokensCost: 0.1,
      cachedInputPerMillionTokensCost: 0.01,
      outputPerMillionTokensCost: 0.5,
      longContext: {
        aboveInputTokens: OPENAI_LONG_CONTEXT_INPUT_TOKENS,
        inputPerMillionTokensCost: 0.2,
        cacheWriteInputPerMillionTokensCost: 0.2,
        cachedInputPerMillionTokensCost: 0.02,
        outputPerMillionTokensCost: 0.75,
      },
    },
  ],
  [
    "gpt-6.1-terra",
    {
      inputPerMillionTokensCost: 1,
      cacheWriteInputPerMillionTokensCost: 1,
      cachedInputPerMillionTokensCost: 0.05,
      outputPerMillionTokensCost: 5,
      longContext: {
        aboveInputTokens: OPENAI_LONG_CONTEXT_INPUT_TOKENS,
        inputPerMillionTokensCost: 2,
        cacheWriteInputPerMillionTokensCost: 2,
        cachedInputPerMillionTokensCost: 0.1,
        outputPerMillionTokensCost: 7.5,
      },
    },
  ],
  [
    "gpt-6.1-sol",
    {
      inputPerMillionTokensCost: 2,
      cacheWriteInputPerMillionTokensCost: 2,
      cachedInputPerMillionTokensCost: 0.1,
      outputPerMillionTokensCost: 10,
      longContext: {
        aboveInputTokens: OPENAI_LONG_CONTEXT_INPUT_TOKENS,
        inputPerMillionTokensCost: 4,
        cacheWriteInputPerMillionTokensCost: 4,
        cachedInputPerMillionTokensCost: 0.2,
        outputPerMillionTokensCost: 15,
      },
    },
  ],
  [
    "gpt-6.2-sol",
    {
      inputPerMillionTokensCost: 2,
      cacheWriteInputPerMillionTokensCost: 2,
      cachedInputPerMillionTokensCost: 0.1,
      outputPerMillionTokensCost: 10,
      longContext: {
        aboveInputTokens: OPENAI_LONG_CONTEXT_INPUT_TOKENS,
        inputPerMillionTokensCost: 4,
        cacheWriteInputPerMillionTokensCost: 4,
        cachedInputPerMillionTokensCost: 0.2,
        outputPerMillionTokensCost: 15,
      },
    },
  ],
  [
    "gpt-6.2-astra",
    {
      inputPerMillionTokensCost: 8,
      cacheWriteInputPerMillionTokensCost: 8,
      cachedInputPerMillionTokensCost: 0.4,
      outputPerMillionTokensCost: 40,
      longContext: {
        aboveInputTokens: OPENAI_LONG_CONTEXT_INPUT_TOKENS,
        inputPerMillionTokensCost: 16,
        cacheWriteInputPerMillionTokensCost: 16,
        cachedInputPerMillionTokensCost: 0.8,
        outputPerMillionTokensCost: 60,
      },
    },
  ],
  [
    "claude-haiku-5-5",
    {
      inputPerMillionTokensCost: 0.1,
      cacheWriteInputPerMillionTokensCost: 0.125,
      cachedInputPerMillionTokensCost: 0.01,
      outputPerMillionTokensCost: 0.5,
      longContext: {
        aboveInputTokens: HAIKU_LONG_CONTEXT_INPUT_TOKENS,
        inputPerMillionTokensCost: 0.5,
        cacheWriteInputPerMillionTokensCost: 0.625,
        cachedInputPerMillionTokensCost: 0.05,
        outputPerMillionTokensCost: 2.5,
      },
    },
  ],
  [
    "claude-sonnet-5-5",
    {
      inputPerMillionTokensCost: 2,
      cacheWriteInputPerMillionTokensCost: 2.5,
      cachedInputPerMillionTokensCost: 0.1,
      outputPerMillionTokensCost: 10,
    },
  ],
  [
    "claude-opus-5-5",
    {
      inputPerMillionTokensCost: 4,
      cacheWriteInputPerMillionTokensCost: 5,
      cachedInputPerMillionTokensCost: 0.2,
      outputPerMillionTokensCost: 20,
    },
  ],
  [
    "claude-fable-5-2",
    {
      inputPerMillionTokensCost: 8,
      cacheWriteInputPerMillionTokensCost: 10,
      cachedInputPerMillionTokensCost: 0.2,
      outputPerMillionTokensCost: 40,
    },
  ],
]);

export const E2B_VCPU_SECOND_COST_CENTS = 0.0014;

export const E2B_GIB_SECOND_COST_CENTS = 0.00045;

export const TOKEN_RATE_UNIT = "1M tokens";

export const RATE_CENTS_SCALE = 1_000_000;
