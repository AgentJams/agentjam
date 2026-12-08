import { CHAIN_FILES_NOTE } from "@agentjam/lib-harness";
import { modelChoiceSchema } from "@agentjam/lib-models";
import { z } from "zod";
import { BriefServices } from "../../briefs/services.js";
import {
  RESEARCH_AGENT_NAME,
  RESEARCH_SKILL,
} from "../../research/constants.js";
import {
  ACCOUNT_BRIEF_MIN_AUTHORIZED_CENTS,
  ACCOUNT_BRIEF_SKILL,
  MARKUP_BPS,
} from "../constants.js";
import { defineSkill, shortTextSchema } from "../types.js";
import { describeSkill, resultArtifact } from "../utils.js";

const accountBriefInputSchema = z.object({
  company: shortTextSchema.describe("The company's name"),
  companyUrl: z
    .url()
    .optional()
    .describe(
      "The company's website, which tells it apart from others of the same name",
    ),
  offer: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .optional()
    .describe(
      "What the requester sells, so the brief judges the fit and suggests an angle for a first conversation",
    ),
  ...modelChoiceSchema(
    undefined,
    `The model ${RESEARCH_AGENT_NAME} researches the company with`,
  ).shape,
});

export const accountBrief = defineSkill({
  name: ACCOUNT_BRIEF_SKILL,
  description: describeSkill({
    name: ACCOUNT_BRIEF_SKILL,
    summary:
      `Briefs a seller on one company before a conversation, through ${RESEARCH_AGENT_NAME}'s ` +
      `${RESEARCH_SKILL} skill: what the company sells, its size and stage, what changed there ` +
      "in the last year with dates and sources, who would own a purchase, and an angle for a first conversation. " +
      `Attached files, such as notes from an earlier call, go on to ${RESEARCH_SKILL} with the request. ${CHAIN_FILES_NOTE}`,
    result:
      '{"company","companyUrl","brief"}, where brief is the account brief in Markdown',
  }),
  input: accountBriefInputSchema,
  price: {
    model: "cost_plus",
    markupBps: MARKUP_BPS,
    minAuthorizedCents: ACCOUNT_BRIEF_MIN_AUTHORIZED_CENTS,
    currency: "usd",
  },
  runsAs: ["oneOff"],
  perform: async (task, context) =>
    resultArtifact(
      ACCOUNT_BRIEF_SKILL,
      await BriefServices.brief(task.input, { ...context, task }),
    ),
});
