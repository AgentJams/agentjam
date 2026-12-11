import type { Price, PriceRate } from "@agentjam/sdk";
import type { LanguageModel, LanguageModelUsage } from "ai";
import {
  E2B_GIB_SECOND_COST_CENTS,
  E2B_VCPU_SECOND_COST_CENTS,
  MODEL_COSTS,
  RATE_CENTS_SCALE,
  TOKEN_RATE_UNIT,
} from "./constants.js";
import type { MeteredTerms, TokenCounts, TokenRates } from "./types.js";

const modelCostMetadata = (model: LanguageModel) => {
  const modelId =
    typeof model === "string" ? model.split("/").at(-1)! : model.modelId;

  const costMetadata = MODEL_COSTS.get(modelId);

  if (costMetadata === undefined) {
    throw new Error(`Model ${modelId} is not currently supported`);
  }

  return costMetadata;
};

const blendedRate = ({
  inputPerMillionTokensCost,
  outputPerMillionTokensCost,
}: TokenRates) => inputPerMillionTokensCost + outputPerMillionTokensCost;

export const computeUsageCostCents = (
  model: LanguageModel,
  usage: LanguageModelUsage,
) => {
  if (
    usage.inputTokens === undefined ||
    usage.inputTokenDetails.cacheReadTokens === undefined ||
    usage.outputTokens === undefined
  ) {
    throw new Error("Unsupported provider: provider must report token usage");
  }

  return computeTokenCostCents(model, {
    inputTokens: usage.inputTokens,
    cachedInputTokens: usage.inputTokenDetails.cacheReadTokens,
    cacheWriteTokens: usage.inputTokenDetails.cacheWriteTokens ?? 0,
    outputTokens: usage.outputTokens,
  });
};

export const computeTokenCostCents = (
  model: LanguageModel,
  {
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
  }: TokenCounts,
) => {
  const { longContext, ...shortContext } = modelCostMetadata(model);

  const {
    inputPerMillionTokensCost,
    cacheWriteInputPerMillionTokensCost,
    cachedInputPerMillionTokensCost,
    outputPerMillionTokensCost,
  } =
    longContext !== undefined && inputTokens > longContext.aboveInputTokens
      ? longContext
      : shortContext;

  const uncachedInputTokens =
    inputTokens - cachedInputTokens - cacheWriteTokens;

  const costDollars =
    (uncachedInputTokens * inputPerMillionTokensCost +
      cacheWriteTokens * cacheWriteInputPerMillionTokensCost +
      cachedInputTokens * cachedInputPerMillionTokensCost +
      outputTokens * outputPerMillionTokensCost) /
    1_000_000;

  return costDollars * 100;
};

export const priceRatio = (model: LanguageModel, anchor: LanguageModel) =>
  blendedRate(modelCostMetadata(model)) /
  blendedRate(modelCostMetadata(anchor));

export const sandboxCostCents = (
  seconds: number,
  vcpus: number,
  memoryGiB: number,
) =>
  seconds *
  (vcpus * E2B_VCPU_SECOND_COST_CENTS + memoryGiB * E2B_GIB_SECOND_COST_CENTS);

const roundRateCents = (cents: number) =>
  Math.round(cents * RATE_CENTS_SCALE) / RATE_CENTS_SCALE;

const constructTokenRate = (item: string, dollarsPerMillion: number) => ({
  item,
  unit: TOKEN_RATE_UNIT,
  cents: roundRateCents(dollarsPerMillion * 100),
});

export const constructMeteredPrice = (terms: MeteredTerms): Price => ({
  model: "metered",
  currency: "usd",
  ...terms,
});

export const constructModelRates = (model: string): PriceRate[] => {
  const {
    inputPerMillionTokensCost,
    cacheWriteInputPerMillionTokensCost,
    cachedInputPerMillionTokensCost,
    outputPerMillionTokensCost,
  } = modelCostMetadata(model);

  const cacheWriteRates =
    cacheWriteInputPerMillionTokensCost === inputPerMillionTokensCost
      ? []
      : [
          constructTokenRate(
            `${model} cache writes`,
            cacheWriteInputPerMillionTokensCost,
          ),
        ];

  return [
    constructTokenRate(`${model} input`, inputPerMillionTokensCost),
    constructTokenRate(
      `${model} cached input`,
      cachedInputPerMillionTokensCost,
    ),
    ...cacheWriteRates,
    constructTokenRate(`${model} output`, outputPerMillionTokensCost),
  ];
};

export const constructSandboxRate = (
  vcpus: number,
  memoryGiB: number,
): PriceRate => ({
  item: `Sandbox, ${vcpus} vCPU and ${memoryGiB} GiB`,
  unit: "minute",
  cents: roundRateCents(sandboxCostCents(60, vcpus, memoryGiB)),
});
