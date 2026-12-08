import { GmailAdapter } from "../src/mail/adapters/gmail.js";
import { OutlookAdapter } from "../src/mail/adapters/outlook.js";
import type { MailAdapter, MailProvider } from "../src/mail/types.js";
import { mailboxAddresses } from "../src/mail/utils.js";
import {
  bodyOf,
  gmailServer,
  headerOf,
  type FakeEmail,
  type FakeGmailMessage,
} from "./fakes.js";
import {
  FOLDER_IDS,
  graphServer,
  type FakeGraphMessage,
} from "./graphFakes.js";

export interface FakeMessageOptions {
  read?: boolean;
  archived?: boolean;
  draft?: boolean;
  /** Whether the mailbox's owner sent the message, which files it with the sent mail instead of the inbox. */
  sent?: boolean;
  labels?: string[];
  receivedAt?: Date;
  /** The id of the thread the message joins, as `threadOf` gives it. */
  threadId?: string;
}

export interface FakeDraft {
  id: string;
  threadId: string;
  to: string[];
  subject: string;
  body: string;
}

export interface FakeMessageState {
  place: "inbox" | "archive" | "trash" | "drafts";
  read: boolean;
  labels: string[];
}

interface FakeWrite {
  method: string;
  path: string;
}

/**
 * One fake mailbox behind either provider's fake server, described the same way for both, so a test of the
 * bulk harness runs unchanged against Gmail and Outlook.
 */
export interface FakeBulkMailbox {
  provider: MailProvider;
  start(): Promise<void>;
  stop(): Promise<void>;
  /**
   * Empties the mailbox, leaving it one label the owner made.
   *
   * @param label The name of the label the owner made.
   */
  reset(label: string): void;
  adapter(): MailAdapter;
  deliver(email: FakeEmail, options?: FakeMessageOptions): Promise<string>;
  /**
   * Reads where each message is, whether it's read and the owner's labels on it.
   *
   * @return Each message's state, by message id.
   */
  states(): Record<string, FakeMessageState>;
  /**
   * Reads everything the provider stores about each message that a change can alter.
   *
   * @return What the provider stores about each message, by message id.
   */
  raw(): Record<string, unknown>;
  /**
   * Finds the thread a message is in.
   *
   * @param messageId The id of the message.
   * @return The id of the thread.
   */
  threadOf(messageId: string): string;
  /**
   * Lists the drafts the server was asked to save.
   *
   * @return The drafts, each with the id the server gave it.
   */
  drafts(): FakeDraft[];
  /**
   * Lists the drafts the server was asked to send.
   *
   * @return The emails sent, oldest first, each with the id of its message.
   */
  sent(): FakeDraft[];
  /**
   * Lists the labels the owner made.
   *
   * @return The names of the labels.
   */
  labels(): string[];
  /**
   * Counts the pages of search results the server has served.
   *
   * @return How many pages the server has served.
   */
  searchPages(): number;
  /**
   * Lists every request the server has received that could change the mailbox.
   *
   * @return The requests, each with its method and path.
   */
  writes(): FakeWrite[];
}

const gmailLabelName = (id: string) =>
  gmailServer.labels.find((label) => label.id === id)!.name;

const gmailUserLabelIds = () =>
  gmailServer.labels.filter(({ type }) => type === "user").map(({ id }) => id);

const gmailEmail = (
  id: string,
  { threadId, raw }: FakeGmailMessage,
): FakeDraft => ({
  id,
  threadId,
  to: mailboxAddresses(headerOf(raw, "To") ?? ""),
  subject: headerOf(raw, "Subject") ?? "",
  body: bodyOf(raw),
});

export const gmailMailbox: FakeBulkMailbox = {
  provider: "gmail",
  start: () => gmailServer.start(),
  stop: () => gmailServer.stop(),
  reset: (label) => {
    gmailServer.reset();
    gmailServer.labels.push({ id: "Label_owner", name: label, type: "user" });
  },
  adapter: () => new GmailAdapter("google-test-token", gmailServer.rootUrl),
  deliver: async (
    email,
    {
      read = false,
      archived = false,
      draft = false,
      sent = false,
      labels = [],
      receivedAt,
      threadId,
    } = {},
  ) => {
    const filed = archived || draft || sent;

    const labelIds = [
      ...(draft ? ["DRAFT"] : []),
      ...(sent ? ["SENT"] : []),
      ...(filed ? [] : ["INBOX"]),
      ...(read || draft || sent ? [] : ["UNREAD"]),
      ...labels.map(
        (name) => gmailServer.labels.find((label) => label.name === name)!.id,
      ),
    ];

    const { id } = await gmailServer.deliver(email, {
      labelIds,
      ...(receivedAt !== undefined && { receivedAt }),
      ...(threadId !== undefined && { threadId }),
    });

    return id;
  },
  threadOf: (messageId) =>
    gmailServer.messages.find(({ id }) => id === messageId)!.threadId,
  drafts: () =>
    gmailServer.drafts.map(({ id, message }) => gmailEmail(id, message)),
  sent: () =>
    gmailServer.sent.map((message) => gmailEmail(message.id, message)),
  states: () =>
    Object.fromEntries(
      gmailServer.messages.map(({ id, labelIds }) => [
        id,
        {
          place: labelIds.includes("TRASH")
            ? "trash"
            : labelIds.includes("DRAFT")
              ? "drafts"
              : labelIds.includes("INBOX")
                ? "inbox"
                : "archive",
          read: !labelIds.includes("UNREAD"),
          labels: labelIds
            .filter((labelId) => gmailUserLabelIds().includes(labelId))
            .map(gmailLabelName)
            .toSorted(),
        },
      ]),
    ),
  raw: () =>
    Object.fromEntries(
      gmailServer.messages.map(({ id, labelIds }) => [id, labelIds.toSorted()]),
    ),
  labels: () =>
    gmailServer.labels
      .filter(({ type }) => type === "user")
      .map(({ name }) => name),
  searchPages: () =>
    gmailServer.requests.filter(
      ({ method, path }) => method === "GET" && path === "/messages",
    ).length,
  writes: () =>
    gmailServer.requests
      .filter(({ method }) => method !== "GET")
      .map(({ method, path }) => ({ method, path })),
};

const graphPlace = (parentFolderId: string): FakeMessageState["place"] => {
  switch (parentFolderId) {
    case FOLDER_IDS.inbox:
      return "inbox";

    case FOLDER_IDS.deleteditems:
      return "trash";

    case FOLDER_IDS.drafts:
      return "drafts";

    default:
      return "archive";
  }
};

const graphEmail = (message: FakeGraphMessage): FakeDraft => ({
  id: message.id,
  threadId: message.conversationId,
  to: (message.toRecipients ?? []).map(
    ({ emailAddress }) => emailAddress.address ?? "",
  ),
  subject: message.subject ?? "",
  body: message.body ?? "",
});

export const outlookMailbox: FakeBulkMailbox = {
  provider: "outlook",
  start: () => graphServer.start(),
  stop: () => graphServer.stop(),
  reset: (label) => {
    graphServer.reset();
    graphServer.categories.push({ displayName: label, color: "preset0" });
  },
  adapter: () =>
    new OutlookAdapter("microsoft-test-token", graphServer.rootUrl),
  deliver: async (
    email,
    {
      read = false,
      archived = false,
      draft = false,
      sent = false,
      labels = [],
      receivedAt,
      threadId,
    } = {},
  ) => {
    const message = await graphServer.deliver(email, {
      folder: draft
        ? "drafts"
        : sent
          ? "sentitems"
          : archived
            ? "archive"
            : "inbox",
      categories: labels,
      ...(receivedAt !== undefined && { receivedAt }),
      ...(threadId !== undefined && { conversationId: threadId }),
    });

    message.isRead = read || sent;

    return message.id;
  },
  threadOf: (messageId) =>
    graphServer.messages.find(({ id }) => id === messageId)!.conversationId,
  drafts: () => graphServer.drafts.map(graphEmail),
  sent: () => graphServer.sent.map(graphEmail),
  states: () =>
    Object.fromEntries(
      graphServer.messages.map(({ id, parentFolderId, isRead, categories }) => [
        id,
        {
          place: graphPlace(parentFolderId),
          read: isRead,
          labels: categories.toSorted(),
        },
      ]),
    ),
  raw: () =>
    Object.fromEntries(
      graphServer.messages.map(({ id, parentFolderId, isRead, categories }) => [
        id,
        { parentFolderId, isRead, categories: categories.toSorted() },
      ]),
    ),
  labels: () => graphServer.categories.map(({ displayName }) => displayName),
  searchPages: () =>
    graphServer.requests.filter(
      ({ method, query }) => method === "GET" && query.has("$search"),
    ).length,
  writes: () =>
    graphServer.requests
      .flatMap(({ method, path, body }): FakeWrite[] =>
        path === "/$batch"
          ? body.requests!.map((request) => ({
              method: request.method,
              path: request.url,
            }))
          : [{ method, path }],
      )
      .filter(({ method }) => method !== "GET"),
};
