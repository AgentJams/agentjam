import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import {
  computeTokenCostCents,
  constructMeteredPrice,
  constructModelRates,
  constructSandboxRate,
  MODEL_COSTS,
  priceRatio,
} from "../src/index.js";

const MODELS = [...MODEL_COSTS.keys()];

describe("priceRatio", () => {
  it("prices each model against another by its input and output rates", () => {
    expect(priceRatio("gpt-6-luna", "gpt-6-luna")).toBe(1);
    expect(priceRatio("gpt-6.1-sol", "gpt-6-luna")).toBe(20);
    expect(priceRatio("claude-opus-5-5", "gpt-6-luna")).toBe(40);
    expect(priceRatio("claude-fable-5-2", "gpt-6-luna")).toBe(80);
    expect(priceRatio("gpt-6-luna", "claude-opus-5-5")).toBeCloseTo(1 / 40, 10);
  });

  it.each(MODELS)(
    "gives %s the same ratio to every model for its input rate alone and its output rate alone",
    (model) => {
      const rates = MODEL_COSTS.get(model)!;

      for (const anchor of MODELS) {
        const anchorRates = MODEL_COSTS.get(anchor)!;
        const ratio = priceRatio(model, anchor);

        expect(
          rates.inputPerMillionTokensCost /
            anchorRates.inputPerMillionTokensCost,
        ).toBeCloseTo(ratio, 10);

        expect(
          rates.outputPerMillionTokensCost /
            anchorRates.outputPerMillionTokensCost,
        ).toBeCloseTo(ratio, 10);
      }
    },
  );

  it("reads the model a gateway id or a provider model names", () => {
    expect(priceRatio("openai/gpt-6.1-sol", "gpt-6-luna")).toBe(20);

    expect(
      priceRatio(
        new MockLanguageModelV4({ modelId: "claude-opus-5-5" }),
        "gpt-6.1-sol",
      ),
    ).toBe(2);
  });

  it("refuses a model it has no prices for", () => {
    expect(() => priceRatio("gemini-pro-latest", "gpt-6-luna")).toThrow(
      "Model gemini-pro-latest is not currently supported",
    );
  });
});

describe("computeTokenCostCents", () => {
  it("prices cached, cache-written and uncached input apart from output", () => {
    const costCents = computeTokenCostCents("claude-opus-5-5", {
      inputTokens: 1_500_000,
      cachedInputTokens: 1_000_000,
      cacheWriteTokens: 100_000,
      outputTokens: 100_000,
    });

    expect(costCents).toBeCloseTo(160 + 50 + 20 + 200, 10);
  });
});

describe("constructModelRates", () => {
  it("lists a model's token rates in cents per million tokens", () => {
    expect(constructModelRates("gpt-6.1-sol")).toEqual([
      { item: "gpt-6.1-sol input", unit: "1M tokens", cents: 200 },
      { item: "gpt-6.1-sol cached input", unit: "1M tokens", cents: 10 },
      { item: "gpt-6.1-sol output", unit: "1M tokens", cents: 1000 },
    ]);
  });

  it("lists cache writes only when they cost more than input", () => {
    expect(constructModelRates("claude-haiku-5-5")).toEqual([
      { item: "claude-haiku-5-5 input", unit: "1M tokens", cents: 10 },
      { item: "claude-haiku-5-5 cached input", unit: "1M tokens", cents: 1 },
      { item: "claude-haiku-5-5 cache writes", unit: "1M tokens", cents: 12.5 },
      { item: "claude-haiku-5-5 output", unit: "1M tokens", cents: 50 },
    ]);
  });
});

describe("constructSandboxRate", () => {
  it("prices a sandbox by the minute", () => {
    expect(constructSandboxRate(4, 8)).toEqual({
      item: "Sandbox, 4 vCPU and 8 GiB",
      unit: "minute",
      cents: 0.552,
    });
  });
});

describe("constructMeteredPrice", () => {
  it("prices in US dollars by the metered model", () => {
    const rates = constructModelRates("gpt-6-luna");

    expect(
      constructMeteredPrice({
        holdCents: 50,
        rates,
        typicalCents: { low: 5, high: 20 },
        note: "Raw model cost, no markup.",
      }),
    ).toEqual({
      model: "metered",
      currency: "usd",
      holdCents: 50,
      rates,
      typicalCents: { low: 5, high: 20 },
      note: "Raw model cost, no markup.",
    });
  });
});
