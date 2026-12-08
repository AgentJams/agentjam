import type { ConnectionHolder } from "@agentjam/sdk";
import { simpleParser, type AddressObject } from "mailparser";
import { createHash } from "node:crypto";
import MailComposer from "nodemailer/lib/mail-composer";
import { DRAFT_MESSAGE_ID_DOMAIN, MAX_EMAIL_CHARACTERS } from "./constants.js";
import type {
  EventSubscription,
  IncomingEmail,
  Mailbox,
  ReplyDraft,
  WatchSnapshot,
} from "./types.js";

const addressText = (addresses: AddressObject | AddressObject[] | undefined) =>
  [addresses ?? []]
    .flat()
    .map(({ text }) => text)
    .join(", ");

export class CursorExpiredError extends Error {}

export const parseIncomingEmail = async (
  source: Buffer | string,
): Promise<IncomingEmail> => {
  const parsed = await simpleParser(source);

  return {
    messageId: parsed.messageId,
    from: parsed.from?.text ?? "",
    to: addressText(parsed.to),
    replyTo: (parsed.replyTo ?? parsed.from)?.text ?? "",
    subject: parsed.subject ?? "",
    date: parsed.date?.toISOString() ?? "",
    references:
      typeof parsed.references === "string"
        ? [parsed.references]
        : (parsed.references ?? []),
    text: (parsed.text ?? "").slice(0, MAX_EMAIL_CHARACTERS),
    fullText: parsed.text ?? "",
  };
};

export const subscriptionHolder = ({
  requester,
  scheduleId,
}: EventSubscription): ConnectionHolder =>
  // INVARIANT: the SDK holds a trigger schedule's grant for the schedule's requester under the schedule's id,
  // and releases it once the schedule ends.
  ({ requester, id: scheduleId });

export const isWatching = ({
  rules,
  subscriptions,
}: Pick<WatchSnapshot, "rules" | "subscriptions">) =>
  rules.length > 0 || subscriptions.length > 0;

export const draftMessageId = (
  { provider, emailAddress }: Mailbox,
  emailKey: string,
) => {
  const digest = createHash("sha256")
    .update(`${provider}:${emailAddress}:${emailKey}`)
    .digest("hex")
    .slice(0, 32);

  return `<${digest}@${DRAFT_MESSAGE_ID_DOMAIN}>`;
};

export const composeReplyDraft = ({
  email,
  from,
  body,
  messageId,
}: ReplyDraft) => {
  const subject = /^re:/i.test(email.subject)
    ? email.subject
    : `Re: ${email.subject}`;

  const threading = email.messageId && {
    inReplyTo: email.messageId,
    references: [...email.references, email.messageId],
  };

  return new MailComposer({
    from,
    to: email.replyTo,
    subject,
    text: body,
    messageId,
    ...threading,
  })
    .compile()
    .build();
};
