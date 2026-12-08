import type { LanguageModelUsage } from "ai";
import type { EmailEventData } from "../events/types.js";
import { fitBodyText } from "../events/utils.js";
import type { CategorizedEmail, DecisionUsage } from "./types.js";

export const categorizedEmail = (email: EmailEventData, labels: string[]) =>
  fitBodyText<CategorizedEmail>({ ...email, labels });

export const categoryQuestionId = (index: number) => `category${index}`;

export const decisionUsage = ({
  inputTokens,
  outputTokens,
  totalTokens,
}: DecisionUsage): LanguageModelUsage => ({
  inputTokens,
  inputTokenDetails: {
    noCacheTokens: inputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  },
  outputTokens,
  outputTokenDetails: { textTokens: outputTokens, reasoningTokens: 0 },
  totalTokens,
});
