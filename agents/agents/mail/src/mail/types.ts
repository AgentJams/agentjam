import { z } from "zod";
import type { OUTLOOK_SEARCH_FOLDERS } from "./constants.js";

export type MailProvider = "gmail" | "outlook";

export interface GraphPage<Item> {
  value: Item[];
  "@odata.nextLink"?: string;
  "@odata.deltaLink"?: string;
}

export interface GraphBatchRequest {
  id: string;
  method: "GET" | "POST" | "PATCH" | "DELETE";
  url: string;
  body?: unknown;
}

export interface GraphBatchResponse {
  id: string;
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface GraphRecipient {
  emailAddress: { name?: string; address?: string };
}

export interface GraphMessage {
  id: string;
  conversationId: string;
  receivedDateTime: string;
  subject?: string | null;
  from?: GraphRecipient | null;
  replyTo?: GraphRecipient[];
  toRecipients?: GraphRecipient[];
  ccRecipients?: GraphRecipient[];
  bccRecipients?: GraphRecipient[];
  categories?: string[];
  bodyPreview?: string;
  body?: { contentType: string; content: string };
  isDraft?: boolean;
  isRead?: boolean;
  parentFolderId?: string;
  internetMessageHeaders?: GraphHeader[];
  "@removed"?: { reason: string };
}

export interface GraphHeader {
  name: string;
  value: string;
}

export interface GmailLabelChange {
  addLabelIds?: string[];
  removeLabelIds?: string[];
}

export interface GraphFolderIds {
  inbox: string;
  trash: string;
}

export interface GraphPatch {
  id: string;
  body: object;
}

export interface GraphCategory {
  displayName: string;
}

export interface GraphUser {
  mail?: string | null;
  userPrincipalName: string;
  proxyAddresses?: string[];
}

export interface MailSearchCriteria {
  text?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  participant?: string | undefined;
  subject?: string | undefined;
  label?: string | undefined;
  after?: Date | undefined;
  before?: Date | undefined;
  limit: number;
}

export type OutlookSearchFolder = (typeof OUTLOOK_SEARCH_FOLDERS)[number];

/** A search written in the provider's own syntax: Gmail's search operators, or Outlook's KQL. */
export interface MailSearch {
  query: string;
  /** The one Outlook folder to search, where Gmail names a folder in the query itself. */
  folder?: OutlookSearchFolder | undefined;
}

export interface MailMatch {
  id: string;
  threadId: string;
}

export interface MailMatchPage {
  matches: MailMatch[];
  nextPageToken: string | undefined;
}

export const mailChangeSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("trash").describe("Move each email to the trash"),
  }),
  z.object({
    action: z
      .literal("archive")
      .describe("Take each email out of the inbox, keeping it and its labels"),
  }),
  z.object({
    action: z.literal("markRead").describe("Mark each email read or unread"),
    read: z.boolean().describe("true to mark read, false to mark unread"),
  }),
  z.object({
    action: z
      .literal("addLabels")
      .describe("Add labels to each email, creating the ones that don't exist"),
    labels: z.array(z.string().min(1)).min(1).describe("The labels' names"),
  }),
  z.object({
    action: z.literal("removeLabels").describe("Remove labels from each email"),
    labels: z
      .array(z.string().min(1))
      .min(1)
      .describe("The labels' names, as listLabels lists them"),
  }),
]);

/** One change the agent can make to an email, each of which a single tool call also makes to a thread. */
export type MailChange = z.infer<typeof mailChangeSchema>;

export type MailChangeAction = MailChange["action"];

export interface MailMessageSummary {
  id: string;
  threadId: string;
  from: string;
  to: string;
  subject: string;
  date: string;
  labels: string[];
  snippet: string;
  draft: boolean;
}

/** A message's summary with everything about it a change can alter, read before the change is made. */
export interface MailMessageState extends MailMessageSummary {
  /** Where the message is, as the provider names it: a Gmail system label, or an Outlook folder's id. */
  folder: string;
  inInbox: boolean;
  inTrash: boolean;
  read: boolean;
  /** The labels on the message that the mailbox's owner made. */
  ownerLabels: string[];
  /** The message's List-Unsubscribe header, which is empty unless a mailing list sent it. */
  unsubscribe: string;
  unsubscribePost: string;
}

/** How to put one message back the way a change found it, holding only what the change altered. */
export interface MailReversal {
  messageId: string;
  /** The folder to move the message back to, as `MailMessageState.folder` named it. */
  folder?: string;
  /** Whether the message was read. */
  read?: boolean;
  /** The labels to put back on the message. */
  addLabels?: string[];
  /** The labels to take off the message again. */
  removeLabels?: string[];
}

export interface MailMessage extends MailMessageSummary {
  cc: string;
  body: string;
}

/** An email to save as a draft, which is a reply when it names the thread it answers. Only `sendDraft` sends one. */
export interface MailDraft {
  /** Who it's addressed to. Left empty on a reply, it goes to whoever the answered email asks replies to go to. */
  to: string[];
  /** Its subject. Left empty on a reply, it's the answered email's subject, after "Re: ". */
  subject: string;
  body: string;
  threadId?: string | undefined;
}

/** A draft as the mailbox holds it, read without its body before it's sent. */
export interface SavedDraft {
  /** The draft's id, which `sendDraft` takes. */
  id: string;
  threadId: string;
  subject: string;
  /** Every address the draft goes to, from its To, Cc and Bcc. */
  recipients: string[];
}

/** What a reply takes from the email it answers, which is the latest email of its thread that isn't a draft. */
export interface AnsweredEmail {
  id: string;
  subject: string;
  from: string;
  replyTo: string;
  to: string;
}

/** The headers that file a reply under the email it answers in its recipient's mail client. */
export interface MailThreading {
  inReplyTo: string;
  references: string[];
}

/** A draft with every field settled, as it's written into a raw message. */
export interface ComposedDraft {
  from: string;
  to: string[];
  subject: string;
  body: string;
  threading: MailThreading | undefined;
}

export interface MailThread {
  id: string;
  messages: MailMessage[];
}

export interface MailAccountAddresses {
  primary: string;
  all: string[];
}

/**
 * The operations every mail provider supports, in provider-neutral terms. Labels are referenced
 * by their human readable names, and each adapter maps them to its provider's identifiers.
 */
export interface MailAdapter {
  /**
   * Lists the addresses the account sends mail as.
   *
   * @return The account's primary address, and every address it sends as (including the primary), lowercased.
   */
  getAccountAddresses(): Promise<MailAccountAddresses>;

  /**
   * Finds messages matching every given criterion, newest first.
   *
   * @param criteria The filters to match, where `participant` matches either sender or recipient.
   * @return Up to `criteria.limit` message summaries.
   */
  searchMessages(criteria: MailSearchCriteria): Promise<MailMessageSummary[]>;

  /**
   * Reads every message of a conversation thread.
   *
   * @param threadId The id of the thread, as returned in a message summary.
   * @return The thread with its messages oldest first.
   */
  getThread(threadId: string): Promise<MailThread>;

  /**
   * Lists the names of every label the mailbox's owner made, leaving out the provider's own folders and states.
   *
   * @return The label names.
   */
  listLabels(): Promise<string[]>;

  /**
   * Moves a conversation thread to the trash.
   *
   * Postcondition: the thread is in the trash, from which the provider may delete it permanently.
   *
   * @param threadId The id of the thread to trash.
   * @return Resolves once the thread is trashed.
   */
  trashThread(threadId: string): Promise<void>;

  /**
   * Archives a conversation thread, taking it out of the inbox without deleting it.
   *
   * Postcondition: no message of the thread is in the inbox, and every message keeps its labels.
   *
   * @param threadId The id of the thread to archive.
   * @return Resolves once the thread is archived.
   */
  archiveThread(threadId: string): Promise<void>;

  /**
   * Marks every message of a conversation thread as read or unread.
   *
   * Postcondition: every message of the thread is read if `read`, else unread.
   *
   * @param threadId The id of the thread to mark.
   * @param read Whether to mark the thread read, rather than unread.
   * @return Resolves once the thread is marked.
   */
  markThreadRead(threadId: string, read: boolean): Promise<void>;

  /**
   * Adds labels to a conversation thread, creating any label that doesn't exist yet.
   *
   * Postcondition: every message of the thread carries every label in `labels`.
   *
   * @param threadId The id of the thread to label.
   * @param labels The names of the labels to add.
   * @return Resolves once the labels are added.
   */
  addLabels(threadId: string, labels: string[]): Promise<void>;

  /**
   * Adds labels to the message with a Message-ID header, creating any label that doesn't exist yet.
   *
   * Postcondition: if the mailbox has the message, it carries every label in `labels`.
   *
   * @param messageId The message's Message-ID header, with or without its angle brackets.
   * @param labels The names of the labels to add.
   * @return Whether the mailbox has the message.
   */
  labelMessage(messageId: string, labels: string[]): Promise<boolean>;

  /**
   * Removes labels from a conversation thread.
   *
   * Precondition: every label in `labels` is one `listLabels` lists.
   *
   * Postcondition: no message of the thread carries a label in `labels`.
   *
   * @param threadId The id of the thread to unlabel.
   * @param labels The names of the labels to remove.
   * @return Resolves once the labels are removed.
   * @throws {Error} If a label doesn't exist in the mailbox.
   */
  removeLabels(threadId: string, labels: string[]): Promise<void>;

  /**
   * Saves an email in the mailbox's drafts, in its thread when it names one, for the owner to review and send.
   *
   * Postcondition: the drafts hold the email, and nothing was sent.
   *
   * @param draft The email, which is a reply when it has a `threadId`: to the latest email of that thread
   * that isn't a draft, or, when `threadId` is a Message-ID header in its angle brackets, to the email with
   * it. A reply left without recipients goes to whoever the answered email asks replies to go to, and one
   * left without a subject keeps the thread's.
   * @return The draft's id.
   * @throws {AgentDeclinedError} If the mailbox has no such thread or email, or the thread holds only drafts.
   */
  createDraft(draft: MailDraft): Promise<string>;

  /**
   * Reads one of the mailbox's drafts, without its body.
   *
   * @param draftId The draft's id, as `createDraft` returned it, or the id of the draft's message, as a search
   * lists it.
   * @return The draft, with the id `sendDraft` takes.
   * @throws {AgentDeclinedError} If the mailbox has no draft with the id.
   */
  readDraft(draftId: string): Promise<SavedDraft>;

  /**
   * Sends one of the mailbox's drafts as it stands, filing it with the sent mail in its thread.
   *
   * Precondition: the draft was just read with `readDraft`, and the task sending it has committed to sending.
   *
   * Postcondition: the email was sent, which can't be undone, and the drafts no longer hold it.
   *
   * @param draftId The draft's id, as `readDraft` gave it.
   * @return Resolves once the provider accepted the email for sending.
   */
  sendDraft(draftId: string): Promise<void>;

  /**
   * Lists one page of the messages matching a search in the provider's own syntax, newest first.
   *
   * @param search The query, and for Outlook the folder to search.
   * @param pageToken The `nextPageToken` of the page before, or nothing for the first page.
   * @return The page's messages, and the token of the next page when there is one.
   */
  searchPage(search: MailSearch, pageToken?: string): Promise<MailMatchPage>;

  /**
   * Reads the summary and current state of messages, without their bodies.
   *
   * @param messageIds The ids of the messages, as `searchPage` returned them.
   * @return The messages the mailbox still has, in the order of `messageIds`.
   */
  describeMessages(messageIds: string[]): Promise<MailMessageState[]>;

  /**
   * Reads messages in full, each with its plain text body.
   *
   * @param messageIds The ids of the messages, as `searchPage` returned them.
   * @return The messages the mailbox still has, in the order of `messageIds`.
   */
  readMessages(messageIds: string[]): Promise<MailMessage[]>;

  /**
   * Reads the summaries of a conversation thread's messages, without their bodies.
   *
   * @param threadId The id of the thread, as a match or a message summary gives it.
   * @return The thread's messages oldest first, which are none when the mailbox has no such thread.
   */
  describeThread(threadId: string): Promise<MailMessageSummary[]>;

  /**
   * Makes one change to messages, without touching the rest of their threads.
   *
   * Precondition: `messages` were just read with `describeMessages`, and none is a draft.
   *
   * Postcondition: the change holds for every message. Nothing is sent or permanently deleted.
   *
   * @param messages The messages to change.
   * @param change The change to make.
   * @return Resolves once every message is changed.
   * @throws {Error} If the change removes a label that doesn't exist in the mailbox.
   */
  changeMessages(
    messages: MailMessageState[],
    change: MailChange,
  ): Promise<void>;

  /**
   * Puts messages back the way a change found them, leaving alone the ones the mailbox no longer has.
   *
   * Postcondition: each message is in the folder, read state and labels its reversal names.
   *
   * @param reversals What to restore on each message.
   * @return Resolves once every message is restored.
   */
  restoreMessages(reversals: MailReversal[]): Promise<void>;
}
