import { modelChoiceSchema, type ModelFactory } from "@agentjam/lib-models";
import { skillsWith } from "@agentjam/sdk";
import { z } from "zod";
import type { AccountBrief } from "../briefs/types.js";
import type { EnrichedPerson } from "../enrichment/types.js";
import type { ExportReport } from "../exports/types.js";
import type { OutreachReport } from "../outreach/types.js";
import type { ProspectReport } from "../prospecting/types.js";
import type { RefreshReport } from "../refresh/types.js";
import { RESEARCH_AGENT_NAME } from "../research/constants.js";
import type { EmailVerification } from "../verification/types.js";
import { MAX_LISTED_FIELD_CHARS, MAX_LISTED_NOTE_CHARS } from "./constants.js";

export const shortTextSchema = z.string().trim().min(1).max(200);

export const researchModelSchema = modelChoiceSchema(
  undefined,
  `The model that runs the research, which ${RESEARCH_AGENT_NAME}'s tasks run on too`,
);

export const personSchema = z.object({
  name: shortTextSchema,
  company: shortTextSchema.optional(),
  companyDomain: shortTextSchema.optional(),
  linkedinUrl: z.url().optional(),
  title: shortTextSchema.optional(),
  location: shortTextSchema.optional(),
});

const listedFieldSchema = z.string().max(MAX_LISTED_FIELD_CHARS).nullish();

/**
 * A prospect as a requester hands one back, such as one of the prospects in `prospect.json`. Its
 * email is a finding, a bare address or missing, and fields it doesn't name are kept as they are.
 */
export const listedProspectSchema = z.looseObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(MAX_LISTED_FIELD_CHARS)
    .describe("The person's full name"),
  firstName: listedFieldSchema,
  lastName: listedFieldSchema,
  title: listedFieldSchema,
  company: listedFieldSchema,
  companyDomain: listedFieldSchema,
  linkedinUrl: listedFieldSchema,
  location: listedFieldSchema,
  phone: listedFieldSchema,
  email: z
    .union([z.email(), z.looseObject({ address: z.email() })])
    .nullish()
    .describe(
      "The person's email address, or the email finding enrichment returned",
    ),
  rationale: z
    .string()
    .max(MAX_LISTED_NOTE_CHARS)
    .nullish()
    .describe("Why the person is on the list"),
});

/** What every skill's `consider` and `perform` receive besides the agent. */
export interface AgentContext {
  /** Builds the model a task's input chose, which runs the prospect skill's research. */
  modelFor: ModelFactory;
}

export const defineSkill = skillsWith<AgentContext>();

export interface SkillOutline {
  name: string;
  summary: string;
  result: string;
}

export type SkillResult =
  | EnrichedPerson
  | ProspectReport
  | { people: EnrichedPerson[] }
  | { results: EmailVerification[] }
  | OutreachReport
  | AccountBrief
  | ExportReport
  | RefreshReport;
