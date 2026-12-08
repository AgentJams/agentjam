import { MODEL_COSTS } from "@agentjam/lib-costs";
import { MODEL_PROVIDERS, SUPPORTED_MODELS } from "@agentjam/lib-models";
import { describe, expect, it } from "vitest";
import {
  MODEL_PROVIDERS as CODER_MODEL_PROVIDERS,
  SUPPORTED_MODELS as CODER_SUPPORTED_MODELS,
} from "../../agents/coder/src/pi/constants.js";

describe("The models agents share", () => {
  it("are all offered by the coder, which factory and security pass their tasks' models to", () => {
    expect(
      SUPPORTED_MODELS.filter(
        (model) =>
          !CODER_SUPPORTED_MODELS.some((coderModel) => coderModel === model),
      ),
    ).toEqual([]);
  });

  it("run on the same provider in the coder", () => {
    for (const model of SUPPORTED_MODELS) {
      expect(CODER_MODEL_PROVIDERS[model], model).toBe(MODEL_PROVIDERS[model]);
    }
  });

  it("all have a price", () => {
    expect(SUPPORTED_MODELS.filter((model) => !MODEL_COSTS.has(model))).toEqual(
      [],
    );
  });
});
