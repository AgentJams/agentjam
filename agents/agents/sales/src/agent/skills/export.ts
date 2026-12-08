import { accept } from "@agentjam/sdk";
import { z } from "zod";
import {
  DEFAULT_LEAD_SOURCE,
  MAX_EXPORT_PROSPECTS,
} from "../../exports/constants.js";
import { ExportServices } from "../../exports/services.js";
import {
  EXPORT_MIN_AUTHORIZED_CENTS,
  EXPORT_SKILL,
  MARKUP_BPS,
} from "../constants.js";
import {
  defineSkill,
  listedProspectSchema,
  shortTextSchema,
} from "../types.js";
import { describeSkill, resultArtifact, sandboxRejection } from "../utils.js";

const exportInputSchema = z.object({
  prospects: z
    .array(listedProspectSchema)
    .min(1)
    .max(MAX_EXPORT_PROSPECTS)
    .describe(
      "The prospects to export, as prospect or enrich-person returned them",
    ),
  source: shortTextSchema
    .default(DEFAULT_LEAD_SOURCE)
    .describe("What the Lead Source column of every row says"),
});

// WARNING: `export` is a reserved word, so the skill's object is named after what it exports.
export const exportProspects = defineSkill({
  name: EXPORT_SKILL,
  description: describeSkill({
    name: EXPORT_SKILL,
    summary:
      "Turns a prospect list into the files a CRM imports, prospects.csv and prospects.xlsx, " +
      "which it delivers beside the JSON artifact. Each has one row per prospect and the columns " +
      "First Name, Last Name, Email, Email Status, Job Title, Company, Website, Phone, LinkedIn URL, " +
      "Location, Lead Source and Notes.",
    result:
      '{"prospects":<how many rows>,"withEmail":<how many have an email>,"files":["prospects.csv","prospects.xlsx"]}',
  }),
  input: exportInputSchema,
  price: {
    model: "cost_plus",
    markupBps: MARKUP_BPS,
    minAuthorizedCents: EXPORT_MIN_AUTHORIZED_CENTS,
    currency: "usd",
  },
  runsAs: ["oneOff"],
  consider: (proposal) => sandboxRejection(proposal) ?? accept(),
  perform: async (task) =>
    resultArtifact(
      EXPORT_SKILL,
      await ExportServices.export(task.input, { task }),
    ),
});
