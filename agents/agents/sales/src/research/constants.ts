import type { SupportedModel } from "@agentjam/lib-models";

export const RESEARCH_AGENT_NAME = "agentjam/research";
export const RESEARCH_SKILL = "Deep Research";

// INVARIANT: written for a Deep Research task on RESEARCH_MAX_PRICE_PRICED_AT, and scaled to the model
// passed on as research's own budgets are, so it stays at or above the skill's minAuthorizedCents.
export const RESEARCH_MAX_PRICE_CENTS = 300;
export const RESEARCH_MAX_PRICE_PRICED_AT: SupportedModel = "gpt-6-luna";
