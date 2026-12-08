import { modelChoiceSchema } from "@agentjam/lib-models";
import { z } from "zod";
import { REPOSITORY_PATTERN } from "../github/constants.js";
import {
  incidentReferenceSchema,
  type IncidentRecord,
} from "../incidents/types.js";
import type { Evidence } from "../investigation/types.js";
import { logChoiceSchema } from "../logs/types.js";

export const observabilityInputSchema = z.object({
  repository: z
    .string()
    .regex(REPOSITORY_PATTERN)
    .describe("The GitHub repository the incident is in, as owner/name"),
  incident: incidentReferenceSchema,
  baseBranch: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The branch to open the pull request against, which defaults to the repository's default branch",
    ),
  draft: z
    .boolean()
    .default(false)
    .describe("Whether the pull request opens as a draft"),
  logs: logChoiceSchema.optional(),
  ...modelChoiceSchema().shape,
});

export type ObservabilityInput = z.output<typeof observabilityInputSchema>;

/** An incident whose evidence decided nothing, with what its investigation tried, if there was one. */
export interface UndecidedIncident {
  incident: IncidentRecord;
  evidence: Evidence | undefined;
}
