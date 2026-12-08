import addressparser from "nodemailer/lib/addressparser";
import type {
  MailChange,
  MailMessageState,
  MailReversal,
} from "../mail/types.js";
import { sameLabel } from "../mail/utils.js";
import { BULK_SNIPPET_CHARACTERS, BULK_TALLY_GROUPS } from "./constants.js";
import type {
  BulkGrouping,
  BulkListedEmail,
  BulkPlanRecord,
  BulkPlanSummary,
  BulkSampleEmail,
  BulkTallyGroup,
} from "./types.js";

const hasLabel = (labels: string[], name: string) =>
  labels.some((label) => sameLabel(label, name));

/**
 * Works out how to put a message back once a change is made to it.
 *
 * @param change The change about to be made.
 * @param state The message as it is now.
 * @return What the change would alter on the message, or undefined if the message is a draft, which is
 * never changed, or is already the way the change leaves it.
 */
export const reversalOf = (
  change: MailChange,
  { id, draft, folder, inInbox, inTrash, read, ownerLabels }: MailMessageState,
): MailReversal | undefined => {
  if (draft) {
    return undefined;
  }

  switch (change.action) {
    case "trash":
      return inTrash ? undefined : { messageId: id, folder };

    case "archive":
      return inInbox ? { messageId: id, folder } : undefined;

    case "markRead":
      return read === change.read ? undefined : { messageId: id, read };

    case "addLabels": {
      const added = change.labels.filter(
        (label) => !hasLabel(ownerLabels, label),
      );

      return added.length === 0
        ? undefined
        : { messageId: id, removeLabels: added };
    }

    case "removeLabels": {
      const removed = ownerLabels.filter((label) =>
        hasLabel(change.labels, label),
      );

      return removed.length === 0
        ? undefined
        : { messageId: id, addLabels: removed };
    }

    default: {
      const unknown: never = change;

      throw new Error(`Unknown change: ${JSON.stringify(unknown)}`);
    }
  }
};

export const senderAddress = (from: string) =>
  (addressparser(from, { flatten: true })[0]?.address ?? from).toLowerCase();

const groupKey = (grouping: BulkGrouping, { from, date }: MailMessageState) => {
  switch (grouping) {
    case "sender":
      return senderAddress(from);

    case "domain":
      return senderAddress(from).split("@").at(-1)!;

    case "month":
      return date.slice(0, 7);

    default: {
      const unknown: never = grouping;

      throw new Error(`Unknown grouping: ${String(unknown)}`);
    }
  }
};

export const tallyGroups = (
  states: MailMessageState[],
  grouping: BulkGrouping,
): BulkTallyGroup[] =>
  [...Map.groupBy(states, (state) => groupKey(grouping, state))]
    .map(([key, group]) => {
      const dates = group.map(({ date }) => date).toSorted();

      return {
        key,
        count: group.length,
        unread: group.filter(({ read }) => !read).length,
        newest: dates.at(-1)!,
        oldest: dates[0]!,
      };
    })
    .toSorted((first, second) => second.count - first.count);

export const largestGroups = (groups: BulkTallyGroup[]) =>
  groups.slice(0, BULK_TALLY_GROUPS);

export const toSample = ({
  from,
  subject,
  date,
}: MailMessageState): BulkSampleEmail => ({ from, subject, date });

export const toListed = ({
  threadId,
  from,
  subject,
  date,
  read,
  snippet,
}: MailMessageState): BulkListedEmail => ({
  threadId,
  from,
  subject,
  date,
  unread: !read,
  snippet: snippet.slice(0, BULK_SNIPPET_CHARACTERS),
});

export const toPlanSummary = ({
  planId,
  query,
  folder,
  change,
  status,
  counts,
  messageIds,
  previewedAt,
  appliedAt,
  undoneAt,
}: BulkPlanRecord): BulkPlanSummary => ({
  planId,
  query,
  ...(folder !== undefined && { folder }),
  change,
  status,
  matched: messageIds.length,
  ...(counts !== undefined && { counts }),
  previewedAt,
  ...(appliedAt !== undefined && { appliedAt }),
  ...(undoneAt !== undefined && { undoneAt }),
});
