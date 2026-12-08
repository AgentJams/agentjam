import type { FinishGate, Skill, Uploads } from "@agentjam/lib-harness";
import { modelChoiceSchema } from "@agentjam/lib-models";
import type { RestoredConversation } from "@agentjam/lib-traces";
import { z } from "zod";
import { REPOSITORY_PATTERN } from "../github/constants.js";
import {
  incidentReferenceSchema,
  type IncidentRecord,
} from "../incidents/types.js";
import type { Evidence } from "../investigation/types.js";
import { logChoiceSchema } from "../logs/types.js";

export const postmortemInputSchema = z.object({
  repository: z
    .string()
    .regex(REPOSITORY_PATTERN)
    .describe("The GitHub repository the incident is in, as owner/name"),
  incident: incidentReferenceSchema,
  logs: logChoiceSchema.optional(),
  ...modelChoiceSchema().shape,
});

export type PostmortemInput = z.output<typeof postmortemInputSchema>;

// INVARIANT: only the host writes these records, into the task's trace, naming the incident the task wrote of.
export const postmortemRecordSchema = z.object({
  postmortem: z.object({ incident: z.string() }),
});

/** The earlier postmortem of the same incident a follow-up revises: its writer's conversation, and the postmortem it delivered when its recap holds it. */
export interface EarlierPostmortem {
  restored: RestoredConversation;
  text: string | undefined;
}

/** What a postmortem is written from. */
export interface PostmortemBrief {
  incident: IncidentRecord;
  // INVARIANT: set only for a follow-up of the same requester's postmortem of the same incident.
  earlier: EarlierPostmortem | undefined;
  /** What the incident's evidence investigation found, or undefined when it was never investigated. */
  evidence: Evidence | undefined;
  skills: Skill[];
  starter: string;
  /** The requester's files copied beside the postmortem. */
  uploads: Uploads;
}

/** Where a postmortem stands while its model writes: how often its finish was refused, and the text accepted. */
export interface PostmortemState extends FinishGate {
  finished: string | undefined;
}

/** One thing the finish gate checks of a postmortem, returning what is wrong with it for the model to fix. */
export type PostmortemCheck = (
  postmortem: string,
  starter: string,
) => string | undefined;
