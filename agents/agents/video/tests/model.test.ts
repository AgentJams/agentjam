import { computeUsageCostCents, MODEL_COSTS } from "@agentjam/lib-costs";
import { SUPPORTED_MODELS } from "@agentjam/lib-models";
import { describe, expect, it } from "vitest";
import { ModelServices } from "../src/model/services.js";
import { modelChoiceSchema } from "../src/model/types.js";

describe("ModelServices", () => {
  it.each(["claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-2"] as const)(
    "builds %s with the Anthropic provider, writing objects as JSON text",
    (model) => {
      const { script, animation, review, objectOutput } =
        ModelServices.videoModels(model);

      expect([script, animation, review]).toEqual(
        Array(3).fill(
          expect.objectContaining({
            modelId: model,
            provider: "anthropic.messages",
          }),
        ),
      );

      expect(objectOutput).toBe("json");
    },
  );

  it.each([
    "gpt-6.2-astra",
    "gpt-6.2-sol",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6-luna",
  ] as const)(
    "builds %s with the OpenAI provider, writing objects with structured outputs",
    (model) => {
      const { script, objectOutput } = ModelServices.videoModels(model);

      expect(script).toEqual(
        expect.objectContaining({
          modelId: model,
          provider: expect.stringMatching(/^openai/),
        }),
      );

      expect(objectOutput).toBe("structured");
    },
  );

  it("defaults to Claude Opus 5.5", () => {
    expect(modelChoiceSchema.parse({})).toEqual({ model: "claude-opus-5-5" });
  });

  it("has a price for every supported model", () => {
    expect(SUPPORTED_MODELS.filter((model) => !MODEL_COSTS.has(model))).toEqual(
      [],
    );
  });

  it("prices the tokens a request writes to the prompt cache and reads from it at their own rates", () => {
    const usage = {
      inputTokens: 1000,
      inputTokenDetails: {
        noCacheTokens: 100,
        cacheReadTokens: 600,
        cacheWriteTokens: 300,
      },
      outputTokens: 100,
      outputTokenDetails: { textTokens: 100, reasoningTokens: 0 },
      totalTokens: 1100,
    };

    expect(
      computeUsageCostCents("anthropic/claude-opus-5-5", usage),
    ).toBeCloseTo(0.402);

    expect(computeUsageCostCents("openai/gpt-6.2-sol", usage)).toBeCloseTo(
      0.186,
    );

    expect(
      computeUsageCostCents("anthropic/claude-opus-5-5", {
        ...usage,
        inputTokenDetails: {
          noCacheTokens: 1000,
          cacheReadTokens: 0,
          cacheWriteTokens: undefined,
        },
      }),
    ).toBeCloseTo(0.6);
  });
});
