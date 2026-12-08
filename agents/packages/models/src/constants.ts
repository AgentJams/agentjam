import type { LanguageModelMiddleware } from "ai";
import type { ModelProvider, ObjectOutput, SupportedModel } from "./types.js";

export const SUPPORTED_MODELS = [
  "gpt-6-luna",
  "gpt-6.1-terra",
  "gpt-6.1-sol",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "claude-haiku-5-5",
  "claude-sonnet-5-5",
  "claude-opus-5-5",
  "claude-fable-5-2",
] as const;

export const DEFAULT_MODEL: SupportedModel = "gpt-6.1-sol";

export const MODEL_PROVIDERS: Record<SupportedModel, ModelProvider> = {
  "gpt-6-luna": "openai",
  "gpt-6.1-terra": "openai",
  "gpt-6.1-sol": "openai",
  "gpt-6.2-sol": "openai",
  "gpt-6.2-astra": "openai",
  "claude-haiku-5-5": "anthropic",
  "claude-sonnet-5-5": "anthropic",
  "claude-opus-5-5": "anthropic",
  "claude-fable-5-2": "anthropic",
};

export const PROVIDER_API_KEYS: Record<ModelProvider, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
};

export const OPENAI_ZERO_DATA_RETENTION: LanguageModelMiddleware = {
  transformParams: async ({ params }) => ({
    ...params,
    providerOptions: {
      ...params.providerOptions,
      openai: { ...params.providerOptions?.openai, store: false },
    },
  }),
};

// WARNING: Anthropic compiles a structured output's schema into a grammar and rejects one it finds too large, and
// @ai-sdk/anthropic drops the limits it can't compile, such as an array's maxItems or a string's minLength, so
// Claude can return an object its own schema then rejects, with no draft left to fix it. Claude writes objects as
// JSON text instead, which is validated and sent back with what is wrong until it matches.
export const OBJECT_OUTPUTS: Record<ModelProvider, ObjectOutput> = {
  anthropic: "json",
  openai: "structured",
};

export const DATA_RETAINING_MODELS: readonly SupportedModel[] = [
  "claude-fable-5-2",
];
