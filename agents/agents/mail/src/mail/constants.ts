import type { MailProvider } from "./types.js";

export const MAIL_PROVIDER_NAMES: Record<MailProvider, string> = {
  gmail: "Gmail",
  outlook: "Outlook",
};

export const MAX_BODY_CHARACTERS = 8_000;

export const DAY_MS = 24 * 60 * 60 * 1000;

export const GMAIL_SUMMARY_HEADERS = ["From", "To", "Subject", "Date"];

export const GMAIL_INBOX_LABEL_ID = "INBOX";

export const GMAIL_UNREAD_LABEL_ID = "UNREAD";

export const GMAIL_DRAFT_LABEL_ID = "DRAFT";

export const GMAIL_TRASH_LABEL_ID = "TRASH";

export const GMAIL_SPAM_LABEL_ID = "SPAM";

// INVARIANT: ordered by which label decides where Gmail shows a message, so a trashed message is in the trash
// whatever other labels it kept.
export const GMAIL_FOLDER_LABEL_IDS = [
  GMAIL_TRASH_LABEL_ID,
  GMAIL_SPAM_LABEL_ID,
  GMAIL_INBOX_LABEL_ID,
];

export const GMAIL_ARCHIVE_FOLDER = "ARCHIVE";

export const GMAIL_STATE_HEADERS = [
  ...GMAIL_SUMMARY_HEADERS,
  "List-Unsubscribe",
  "List-Unsubscribe-Post",
];

export const GMAIL_REPLY_HEADERS = [
  "From",
  "To",
  "Reply-To",
  "Subject",
  "Message-ID",
  "References",
];

export const GMAIL_DRAFT_HEADERS = ["To", "Cc", "Bcc", "Subject"];

export const GMAIL_SEARCH_PAGE_SIZE = 500;

export const GMAIL_DRAFTS_PAGE_SIZE = 500;

export const GMAIL_BATCH_MODIFY_SIZE = 1_000;

// WARNING: Gmail allows each user about 50 message reads a second, so reading more at once only gets throttled.
export const GMAIL_READ_CONCURRENCY = 8;

export const GMAIL_SYSTEM_LABEL_NAMES = [
  "INBOX",
  "SPAM",
  "TRASH",
  "UNREAD",
  "STARRED",
  "IMPORTANT",
  "SENT",
  "DRAFT",
  "CHAT",
  "CATEGORY_PERSONAL",
  "CATEGORY_SOCIAL",
  "CATEGORY_PROMOTIONS",
  "CATEGORY_UPDATES",
  "CATEGORY_FORUMS",
];

export const GRAPH_ROOT_URL = "https://graph.microsoft.com/v1.0";

// INVARIANT: every request asks for immutable ids, which the agent stores, and for bodies as plain text.
export const GRAPH_PREFERENCES =
  'IdType="ImmutableId", outlook.body-content-type="text"';

export const GRAPH_BATCH_SIZE = 20;

export const GRAPH_MAX_ATTEMPTS = 4;

export const GRAPH_DEFAULT_RETRY_MS = 2_000;

export const OUTLOOK_SUMMARY_FIELDS = [
  "id",
  "conversationId",
  "from",
  "toRecipients",
  "subject",
  "receivedDateTime",
  "categories",
  "bodyPreview",
  "isDraft",
];

export const OUTLOOK_STATE_FIELDS = [
  ...OUTLOOK_SUMMARY_FIELDS,
  "parentFolderId",
  "isRead",
  "internetMessageHeaders",
];

export const OUTLOOK_SEARCH_FOLDERS = [
  "inbox",
  "sentitems",
  "drafts",
  "archive",
  "deleteditems",
  "junkemail",
] as const;

export const OUTLOOK_SEARCH_PAGE_SIZE = 250;

export const OUTLOOK_TRASH_FOLDER = "deleteditems";

export const OUTLOOK_ARCHIVE_FOLDER = "archive";

export const OUTLOOK_MESSAGE_FIELDS = [
  ...OUTLOOK_SUMMARY_FIELDS,
  "ccRecipients",
  "body",
];

export const OUTLOOK_REPLY_FIELDS = [
  "id",
  "isDraft",
  "subject",
  "from",
  "replyTo",
  "toRecipients",
];

export const OUTLOOK_DRAFT_FIELDS = [
  "id",
  "conversationId",
  "isDraft",
  "subject",
  "toRecipients",
  "ccRecipients",
  "bccRecipients",
];

export const OUTLOOK_WATCH_FIELDS = [
  "id",
  "receivedDateTime",
  "from",
  "isDraft",
];

// INVARIANT: never change this id, since it's how a retry finds the reply drafts saved before it.
export const OUTLOOK_DRAFT_KEY_PROPERTY =
  "String {8d2f5b1c-3e4a-4f6b-9c7d-1a2b3c4d5e6f} Name AgentJamDraftKey";
