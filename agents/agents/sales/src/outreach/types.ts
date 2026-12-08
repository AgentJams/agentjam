import { z } from "zod";
import type { ListedProspect } from "../prospecting/types.js";

// INVARIANT: these mirror the input of agentjam/mail's Manage Inbox skill and the emails.json it delivers,
// which the mail agent owns. The two agents share no code, so a change there must be made here too.
export const manageInboxInputSchema = z.object({
  allowSending: z.boolean(),
});

export const writtenEmailsSchema = z.array(
  z.object({
    status: z.enum(["drafted", "sent"]),
    draftId: z.string().optional(),
    threadId: z.string(),
    subject: z.string(),
    recipients: z.array(z.string()),
    body: z.string().optional(),
  }),
);

export type ManageInboxInput = z.infer<typeof manageInboxInputSchema>;

export type WrittenEmail = z.infer<typeof writtenEmailsSchema>[number];

/** A prospect to write to, with whatever else is known about them and the thread a follow-up belongs in. */
export interface OutreachProspect extends ListedProspect {
  headline?: string | null | undefined;
  notes?: string | null | undefined;
  threadId?: string | null | undefined;
}

/** A prospect with the address their email goes to. */
export interface AddressedProspect {
  prospect: OutreachProspect;
  to: string;
}

export interface OutreachRequest {
  offer: string;
  sender?: string | undefined;
  instructions?: string | undefined;
  prospects: OutreachProspect[];
  allowSending: boolean;
}

/** An email the mail agent wrote to a prospect, and saved as a draft or sent. */
export interface OutreachEmail extends Omit<WrittenEmail, "recipients"> {
  name: string;
  to: string;
}

/** A prospect no email was written to, and why. */
export interface SkippedProspect {
  name: string;
  reason: string;
}

export interface OutreachReport {
  emails: OutreachEmail[];
  skipped: SkippedProspect[];
}
