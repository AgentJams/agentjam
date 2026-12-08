import type { LanguageModel } from "ai";
import type { SUPPORTED_MODELS } from "./constants.js";

export type SupportedModel = (typeof SUPPORTED_MODELS)[number];

export type ModelProvider = "anthropic" | "openai";

/** How a model returns an object: through the provider's structured outputs, or as JSON text the agent validates. */
export type ObjectOutput = "structured" | "json";

/** Builds the language model a task chose, which tests replace with a mock. */
export type ModelFactory = (model: SupportedModel) => LanguageModel;
