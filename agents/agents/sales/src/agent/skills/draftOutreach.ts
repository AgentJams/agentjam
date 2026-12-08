import { z } from "zod";
import {
  MAIL_AGENT_NAME,
  MANAGE_INBOX_DELEGATE,
  MANAGE_INBOX_SKILL,
  MAX_OUTREACH_PROSPECTS,
} from "../../outreach/constants.js";
import { OutreachServices } from "../../outreach/services.js";
import {
  DRAFT_OUTREACH_MIN_AUTHORIZED_CENTS,
  DRAFT_OUTREACH_SKILL,
  MARKUP_BPS,
  MAX_LISTED_FIELD_CHARS,
  MAX_LISTED_NOTE_CHARS,
} from "../constants.js";
import { defineSkill, listedProspectSchema } from "../types.js";
import { describeSkill, resultArtifact } from "../utils.js";

const outreachProspectSchema = listedProspectSchema.extend({
  headline: z.string().max(MAX_LISTED_FIELD_CHARS).nullish(),
  notes: z
    .string()
    .max(MAX_LISTED_NOTE_CHARS)
    .nullish()
    .describe(
      "Anything else known about the person that an email may draw on, such as a recent post or a hiring signal",
    ),
  threadId: z
    .string()
    .max(MAX_LISTED_FIELD_CHARS)
    .nullish()
    .describe(
      "The id of the mailbox thread to write the email into as a reply, for a follow-up",
    ),
});

const draftOutreachInputSchema = z.object({
  offer: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .describe(
      "What is being offered and the problem it solves, with any proof an email may cite, such as a named customer or a measured result. Nothing else is cited",
    ),
  sender: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe(
      "Who the emails are from: their name, role and company. Each email is signed with the name",
    ),
  instructions: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .optional()
    .describe(
      "Anything else the human asked of the emails, in their words, such as an event to mention or a tone to take",
    ),
  prospects: z
    .array(outreachProspectSchema)
    .min(1)
    .max(MAX_OUTREACH_PROSPECTS)
    .describe(
      "The people to write to, as prospect or enrich-person returned them. One without an email is skipped",
    ),
  allowSending: z
    .boolean()
    .default(false)
    .describe(
      "Whether the emails are sent rather than saved as drafts. Turn it on only when the human asked for them to be sent",
    ),
});

export const draftOutreach = defineSkill({
  name: DRAFT_OUTREACH_SKILL,
  description: describeSkill({
    name: DRAFT_OUTREACH_SKILL,
    summary:
      `Has ${MAIL_AGENT_NAME}'s ${MANAGE_INBOX_SKILL} write a first cold email to each prospect in the ` +
      "requester's own mailbox, from what is known about them, what is being offered and this agent's " +
      "cold email guide, in the requester's own voice. Each email is saved as a draft for the requester " +
      "to review, edit and send, unless `allowSending` is on, when it is sent and can't be recalled, so " +
      "confirm with your human first. A prospect without an email address is skipped, so enrich the list first.",
    result:
      '{"emails":[{"name","to","status","draftId","threadId","subject","body"}],"skipped":[{"name","reason"}]}, ' +
      'where status is "drafted" or "sent", and a sent email has no draftId',
  }),
  input: draftOutreachInputSchema,
  price: {
    model: "cost_plus",
    markupBps: MARKUP_BPS,
    minAuthorizedCents: DRAFT_OUTREACH_MIN_AUTHORIZED_CENTS,
    currency: "usd",
  },
  delegates: [MANAGE_INBOX_DELEGATE],
  runsAs: ["oneOff"],
  irreversible: true,
  perform: async (task, context) =>
    resultArtifact(
      DRAFT_OUTREACH_SKILL,
      await OutreachServices.draft(task.input, { ...context, task }),
    ),
});
