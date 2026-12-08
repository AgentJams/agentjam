import { anthropic } from "@ai-sdk/anthropic";
import { openai } from "@ai-sdk/openai";
import { type LanguageModel, wrapLanguageModel } from "ai";
import {
  MODEL_PROVIDERS,
  OBJECT_OUTPUTS,
  OPENAI_ZERO_DATA_RETENTION,
  PROVIDER_API_KEYS,
  SUPPORTED_MODELS,
} from "./constants.js";
import type { ObjectOutput, SupportedModel } from "./types.js";

class Services {
  public isConfigured(model: SupportedModel) {
    return Boolean(process.env[PROVIDER_API_KEYS[MODEL_PROVIDERS[model]]]);
  }

  public languageModel(model: SupportedModel): LanguageModel {
    const provider = MODEL_PROVIDERS[model];

    switch (provider) {
      case "anthropic":
        return anthropic(model);

      case "openai":
        return wrapLanguageModel({
          model: openai(model),
          middleware: OPENAI_ZERO_DATA_RETENTION,
        });

      default: {
        const unhandled: never = provider;
        throw new Error(`Unhandled model provider: ${String(unhandled)}`);
      }
    }
  }

  public objectOutput(model: LanguageModel): ObjectOutput {
    const name = typeof model === "string" ? model : model.modelId;
    const supported = SUPPORTED_MODELS.find((candidate) => candidate === name);

    if (supported === undefined) {
      throw new Error(`Model ${name} is not currently supported`);
    }

    return OBJECT_OUTPUTS[MODEL_PROVIDERS[supported]];
  }
}

export const ModelServices = new Services();
