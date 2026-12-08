import type { DispatchedEvent } from "@agentjam/sdk";
import type { Types } from "mongoose";
import type { MailProvider } from "../mail/types.js";

export interface Mailbox {
  provider: MailProvider;
  emailAddress: string;
}

export interface AutoDraftRule {
  ruleId: string;
  principal: string;
  requester: string;
  grantId: string;
  filter: string;
  instructions: string;
}

export interface AutoDraftRuleChanges {
  filter?: string | undefined;
  instructions?: string | undefined;
}

export interface EventSubscription {
  scheduleId: string;
  principal: string;
  requester: string;
  since: Date;
}

export interface WatchSnapshot extends Mailbox {
  id: string;
  ownAddresses: string[];
  rules: AutoDraftRule[];
  subscriptions: EventSubscription[];
  watchingSince: Date;
  cursor: string | null;
  syncedThrough: Date;
  owner: string | null;
  fencingToken: number;
}

export interface WatchPull {
  rules?: Partial<AutoDraftRule>;
  subscriptions?: Partial<EventSubscription>;
}

export interface WatchCursor {
  cursor: string;
  syncedThrough: Date;
}

export interface WatchLease {
  id: string;
  fencingToken: number;
}

export type WatchDocument = Omit<WatchSnapshot, "id" | "subscriptions"> & {
  _id: Types.ObjectId;
  leaseExpiresAt: Date;
  subscriptions?: EventSubscription[];
};

export interface EmailClaim {
  watchId: string;
  emailKey: string;
  fencingToken: number;
  claimedAt: Date;
  receivedAt: Date;
  handledAt: Date | null;
}

export interface IncomingEmail {
  messageId: string | undefined;
  from: string;
  to: string;
  replyTo: string;
  subject: string;
  date: string;
  references: string[];
  text: string;
  fullText: string;
}

export interface MailboxEmail {
  id: string;
  receivedAt: Date;
  from: string[];
  isDraft: boolean;
}

export interface MailboxChanges {
  emails: MailboxEmail[];
  cursor: string;
}

export interface ReplyTarget {
  id: string;
  email: IncomingEmail;
}

/**
 * Reads a watched mailbox's new emails and saves reply drafts in it, in provider-neutral terms. Emails are
 * identified by the provider's stable message id, and a cursor is an opaque position in the mailbox's changes,
 * such as Gmail's history id.
 */
export interface MailboxSource {
  /**
   * Lists the emails added to the inbox after a cursor.
   *
   * @param cursor A cursor returned by an earlier `changesSince` or `resync`.
   * @return The added emails, and the cursor to read the next changes from.
   * @throws {CursorExpiredError} If the provider no longer keeps changes from that far back.
   */
  changesSince(cursor: string): Promise<MailboxChanges>;

  /**
   * Lists the inbox's emails received since a time, for when there's no usable cursor.
   *
   * Postcondition: every email added after the returned cursor was taken shows up in the next `changesSince`,
   * so an email may be listed by both.
   *
   * @param since The earliest receipt time to list.
   * @return The emails, and a fresh cursor to read the next changes from.
   */
  resync(since: Date): Promise<MailboxChanges>;

  /**
   * Reads an email's raw RFC 822 message.
   *
   * @param id The email's provider message id.
   * @return The raw message.
   */
  fetchRaw(id: string): Promise<Buffer | string>;

  /**
   * Saves a reply to an email as a draft in its thread, unless a draft with the same key already exists.
   *
   * Postcondition: the mailbox holds a draft keyed by `draftKey`, which Gmail stores as its Message-ID and
   * Outlook as an extended property. Replies are never sent.
   *
   * @param draftKey The draft's key, the same on every attempt for the same email.
   * @param target The email being answered.
   * @param writeBody Writes the reply's body, which is only called when no draft exists yet.
   * @return Whether a draft was created, which is false when one already existed.
   */
  createDraftOnce(
    draftKey: string,
    target: ReplyTarget,
    writeBody: () => Promise<string>,
  ): Promise<boolean>;
}

export type DispatchEvent = (event: DispatchedEvent) => Promise<void>;

export interface ReplyDraft {
  email: IncomingEmail;
  from: string;
  body: string;
  messageId: string;
}
