import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { MODEL_COSTS, priceRatio } from "../src/index.js";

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
