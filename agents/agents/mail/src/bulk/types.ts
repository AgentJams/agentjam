import type {
  MailAdapter,
  MailChange,
  MailChangeAction,
  MailMatch,
  MailMessageSummary,
  MailProvider,
  MailReversal,
  OutlookSearchFolder,
} from "../mail/types.js";
import type { BULK_GROUPINGS } from "./constants.js";

/**
 * Where a plan is in its life. It starts `previewed`, is `applying` while its change is made and `applied`
 * once it is, and is `undoing` while its change is reversed and `undone` once it is.
 */
export type BulkPlanStatus =
  "previewed" | "applying" | "applied" | "undoing" | "undone";

/** Whose plan it is: the principal who asked for it, and the mailbox they asked about. */
export interface BulkOwner {
  principal: string;
  provider: MailProvider;
  emailAddress: string;
}

/** What a bulk call runs with. */
export interface BulkContext {
  adapter: MailAdapter;
  owner: BulkOwner;
  /** The changes the task's skill may make, so a plan gets no power the skill's own tools lack. */
  allowedActions: MailChangeAction[];
  signal: AbortSignal;
}

/** What a bulk call that only reads runs with, which is any mailbox, since it makes no plan to own. */
export type BulkReadContext = Pick<BulkContext, "adapter" | "signal">;

export interface BulkMatches {
  matches: MailMatch[];
  /** Whether the search matches more messages than a plan covers. */
  capped: boolean;
}

export interface BulkCounts {
  /** The messages the change altered. */
  changed: number;
  /** The messages already the way the change leaves them. */
  unchanged: number;
  /** The drafts among the matches, which a plan never changes. */
  drafts: number;
  /** The messages deleted from the mailbox since the dry run. */
  missing: number;
}

export interface BulkPlanRecord extends BulkOwner {
  planId: string;
  query: string;
  folder?: OutlookSearchFolder | undefined;
  change: MailChange;
  messageIds: string[];
  status: BulkPlanStatus;
  reversals: MailReversal[];
  counts?: BulkCounts;
  previewedAt: Date;
  appliedAt?: Date;
  undoneAt?: Date;
}

export type NewBulkPlan = Pick<
  BulkPlanRecord,
  "planId" | "query" | "folder" | "change" | "messageIds" | "previewedAt"
> &
  BulkOwner;

export type BulkPlanSummary = Pick<
  BulkPlanRecord,
  | "planId"
  | "query"
  | "folder"
  | "change"
  | "status"
  | "counts"
  | "previewedAt"
  | "appliedAt"
  | "undoneAt"
> & { matched: number };

export type BulkSampleEmail = Pick<
  MailMessageSummary,
  "from" | "subject" | "date"
>;

/** A dry run's report: how many messages a plan covers and a sample of them, with nothing changed. */
export interface BulkPreview {
  /** The plan to apply, or nothing when no message matched. */
  planId: string | undefined;
  matched: number;
  threads: number;
  capped: boolean;
  newest: BulkSampleEmail[];
  oldest: BulkSampleEmail[];
  /** The labels the change would create, since the mailbox has none by those names. */
  createsLabels: string[];
  /** When the dry run goes stale, after which the plan must be previewed again. */
  expiresAt: Date | undefined;
}

export interface BulkOutcome extends BulkCounts {
  planId: string;
}

export interface BulkUndoOutcome {
  planId: string;
  restored: number;
}

export interface BulkListedEmail extends Pick<
  MailMessageSummary,
  "threadId" | "from" | "subject" | "date"
> {
  unread: boolean;
  /** The start of the email's text. */
  snippet: string;
}

/** Every message matching a search, one line each, as far as a listing reaches. */
export interface BulkListing {
  matched: number;
  threads: number;
  capped: boolean;
  /** The newest matches, which are all of them unless more matched than a listing holds. */
  emails: BulkListedEmail[];
}

export type BulkGrouping = (typeof BULK_GROUPINGS)[number];

export interface BulkTallyGroup {
  key: string;
  count: number;
  unread: number;
  newest: string;
  oldest: string;
}

/** A count of the messages matching a search, and of each group of them when they're grouped. */
export interface BulkTally {
  matched: number;
  threads: number;
  capped: boolean;
  /** How many groups the matches fall into, of which `groups` holds the largest. */
  groupCount: number;
  groups: BulkTallyGroup[];
}
