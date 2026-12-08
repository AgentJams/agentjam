import type { LanguageModel, LanguageModelUsage } from "ai";
import {
  E2B_GIB_SECOND_COST_CENTS,
  E2B_VCPU_SECOND_COST_CENTS,
  MODEL_COSTS,
} from "./constants.js";
import type { TokenRates } from "./types.js";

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

/**
 * Computes the cost of one model request's token usage, pricing the input tokens read from the provider's
 * prompt cache, those written to it, and the rest each at their own rate, at the long-context rates when
 * its prompt is over the model's long-context threshold.
 *
 * Precondition: the model is listed in `MODEL_COSTS`, its provider reports input, cached input, and output
 * tokens, and `usage` is a single request's, such as a step's, since long-context rates apply per request.
 *
 * @param model The model that consumed the tokens, either as a gateway id (e.g. "openai/gpt-6-luna") or a provider model.
 * @param usage The token usage reported by the model.
 * @return The cost in cents, which may be fractional.
 * @throws {Error} If the model isn't supported or its provider doesn't report token usage.
 */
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

  const { longContext, ...shortContext } = modelCostMetadata(model);

  const {
    inputPerMillionTokensCost,
    cacheWriteInputPerMillionTokensCost,
    cachedInputPerMillionTokensCost,
    outputPerMillionTokensCost,
  } =
    longContext !== undefined &&
    usage.inputTokens > longContext.aboveInputTokens
      ? longContext
      : shortContext;

  const cachedInputTokens = usage.inputTokenDetails.cacheReadTokens;
  const cacheWriteTokens = usage.inputTokenDetails.cacheWriteTokens ?? 0;

  const uncachedInputTokens =
    usage.inputTokens - cachedInputTokens - cacheWriteTokens;

  const costDollars =
    (uncachedInputTokens * inputPerMillionTokensCost +
      cacheWriteTokens * cacheWriteInputPerMillionTokensCost +
      cachedInputTokens * cachedInputPerMillionTokensCost +
      usage.outputTokens * outputPerMillionTokensCost) /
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
