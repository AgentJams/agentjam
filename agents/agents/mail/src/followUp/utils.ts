import { DAY_MS } from "../mail/constants.js";
import type { MailMessageSummary } from "../mail/types.js";
import { mailboxAddresses } from "../mail/utils.js";
import type { UnansweredThread } from "./types.js";

const isOwn = (header: string, ownAddresses: string[]) =>
  mailboxAddresses(header).some((address) =>
    ownAddresses.includes(address.toLowerCase()),
  );

export const unansweredOf = (
  thread: MailMessageSummary[],
  ownAddresses: string[],
  now: Date,
): UnansweredThread | undefined => {
  const latest = thread.findLast(({ draft }) => !draft);

  const awaitsAnswer =
    latest !== undefined &&
    isOwn(latest.from, ownAddresses) &&
    mailboxAddresses(latest.to).some(
      (address) => !ownAddresses.includes(address.toLowerCase()),
    );

  return awaitsAnswer
    ? {
        threadId: latest.threadId,
        subject: latest.subject,
        to: latest.to,
        sentAt: latest.date,
        waitingDays: Math.floor(
          (now.getTime() - Date.parse(latest.date)) / DAY_MS,
        ),
        emails: thread.filter(({ draft }) => !draft).length,
      }
    : undefined;
};
