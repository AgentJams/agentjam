import type { LanguageModelUsage } from "ai";
import type { EmailEventData } from "../events/types.js";
import { fitBodyText } from "../events/utils.js";
import { LABEL_LIST_FORMAT } from "./constants.js";
import type { CategorizedEmail, DecisionUsage } from "./types.js";

export const categorizedEmail = (email: EmailEventData, labels: string[]) =>
  fitBodyText<CategorizedEmail>({ ...email, labels });

export const describeLabeling = (labels: string[], isLabeled: boolean) => {
  if (labels.length === 0) {
    return "Added no labels, since the email matched none of the categories.";
  }

  const named = LABEL_LIST_FORMAT.format(
    labels.map((label) => JSON.stringify(label)),
  );

  if (!isLabeled) {
    return `Added no labels, since the email left the mailbox before it could be labeled ${named}.`;
  }

  return `Added the ${labels.length === 1 ? "label" : "labels"} ${named} to the email.`;
};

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
