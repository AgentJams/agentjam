import { z } from "zod";
import { isMailbox } from "./utils.js";

export const draftFieldsSchema = z.object({
  to: z
    .array(
      z.string().refine(isMailbox, "Give each recipient as one email address"),
    )
    .describe(
      "The recipients, each given as one email address. Leave it empty on a reply to address whoever the " +
        "answered email asks replies to go to",
    ),
  subject: z
    .string()
    .describe(
      "The subject line. Leave it empty on a reply to keep the thread's subject",
    ),
  body: z.string().describe("The email's body, as plain text"),
  threadId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "For a reply, the id of the thread to reply in, or the Message-ID header of the email to answer, in its " +
        "angle brackets, as email.json gives it. Leave it out for a new email",
    ),
});

export type DraftFields = z.infer<typeof draftFieldsSchema>;

/** An email a task saved as a draft or sent, as the mailbox held it once it was saved or just before it was sent. */
export interface WrittenEmail {
  status: "drafted" | "sent";
  /** The draft's id, while the email is still a draft. */
  draftId?: string;
  threadId: string;
  subject: string;
  /** Every address it is addressed to, from its To, Cc and Bcc. */
  recipients: string[];
  /** The body, when the task wrote it. */
  body?: string | undefined;
}
