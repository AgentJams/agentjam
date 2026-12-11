import type { Price } from "@agentjam/sdk";

export type MeteredTerms = Omit<
  Extract<Price, { model: "metered" }>,
  "model" | "currency"
>;

export type TypicalCents = NonNullable<MeteredTerms["typicalCents"]>;

export interface TokenRates {
  inputPerMillionTokensCost: number;
  cacheWriteInputPerMillionTokensCost: number;
  cachedInputPerMillionTokensCost: number;
  outputPerMillionTokensCost: number;
}

export interface LongContextRates extends TokenRates {
  /** The prompt length, counting cache reads and writes, above which a request pays these rates. */
  aboveInputTokens: number;
}

// Invariant: counts are one request's, since long-context rates apply per request, and `inputTokens`
// includes the cached and cache-written tokens.
export interface TokenCounts {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

export interface ModelCostMetadata extends TokenRates {
  longContext?: LongContextRates;
}
