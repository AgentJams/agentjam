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

export interface ModelCostMetadata extends TokenRates {
  longContext?: LongContextRates;
}
