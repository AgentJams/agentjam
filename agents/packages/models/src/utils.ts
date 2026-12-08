import { reject, type Proposal } from "@agentjam/sdk";
import { z } from "zod";
import {
  DATA_RETAINING_MODELS,
  DEFAULT_MODEL,
  SUPPORTED_MODELS,
} from "./constants.js";
import { ModelServices } from "./services.js";
import type { SupportedModel } from "./types.js";

const retentionNote = () =>
  `Anthropic retains ${DATA_RETAINING_MODELS.join(" and ")}'s requests for 30 days`;

export const modelChoiceSchema = (
  defaultModel: SupportedModel = DEFAULT_MODEL,
  role = "The model that does the task's work",
) =>
  z.object({
    model: z
      .enum(SUPPORTED_MODELS)
      .default(defaultModel)
      .describe(`${role}. ${retentionNote()}`),
  });

export const unavailableModelMessage = (model: SupportedModel) =>
  `${model} isn't available right now. Choose another model`;

export const modelGate = ({ input }: Proposal) => {
  // INVARIANT: the SDK parses a proposal's input with its skill's schema before `onProposal`, so the input of a skill that takes a model always names one, its default when the requester named none, and a skill that takes none never does.
  const choice = z.object({ model: z.enum(SUPPORTED_MODELS) }).safeParse(input);

  return choice.success && !ModelServices.isConfigured(choice.data.model)
    ? reject(unavailableModelMessage(choice.data.model))
    : undefined;
};
