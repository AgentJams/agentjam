import type { AssistantToolName, BulkToolName, ToolProgress } from "./types.js";

// INVARIANT: every tool here takes a query in the provider's own syntax, so a skill with any of them also
// gets readSkill, to read how that syntax works.
export const QUERY_TOOL_NAMES: AssistantToolName[] = [
  "countEmails",
  "listEmails",
  "readSkill",
];

export const ASSISTANT_MAX_STEPS = 25;

export const MAX_ATTACHMENT_CHARS = 50_000;

export const TEXT_MIME_TYPES = ["application/json", "application/csv"];

export const TOOL_STREAM_PARTS = new Set([
  "tool-call",
  "tool-result",
  "tool-error",
]);

export const TEXT_FILE_EXTENSIONS = [".json", ".csv", ".md", ".txt"];

export const SEND_TOOL_NAMES: AssistantToolName[] = ["sendEmail", "sendDraft"];

export const BULK_CHANGE_TOOL_NAMES: BulkToolName[] = [
  "previewBulkChange",
  "applyBulkChange",
  "undoBulkChange",
  "listBulkChanges",
];

export const TOOL_PROGRESS = new Map<string, ToolProgress>([
  ["readSkill", { working: "Reading a guide", done: "Read a guide" }],
  [
    "countEmails",
    { working: "Counting matching emails", done: "Counted matching emails" },
  ],
  [
    "listEmails",
    { working: "Listing matching emails", done: "Listed matching emails" },
  ],
  ["saveDraft", { working: "Saving a draft", done: "Saved a draft" }],
  ["sendEmail", { working: "Sending an email", done: "Sent an email" }],
  ["sendDraft", { working: "Sending a draft", done: "Sent a draft" }],
  [
    "findUnanswered",
    {
      working: "Looking for unanswered emails",
      done: "Looked for unanswered emails",
    },
  ],
  [
    "listSubscriptions",
    { working: "Looking for mailing lists", done: "Looked for mailing lists" },
  ],
  [
    "extractInvoices",
    {
      working: "Reading emails for invoices",
      done: "Read emails for invoices",
    },
  ],
  [
    "extractEvents",
    { working: "Reading emails for events", done: "Read emails for events" },
  ],
  [
    "previewBulkChange",
    { working: "Dry-running a bulk change", done: "Dry-ran a bulk change" },
  ],
  [
    "applyBulkChange",
    { working: "Applying a bulk change", done: "Applied a bulk change" },
  ],
  [
    "undoBulkChange",
    { working: "Undoing a bulk change", done: "Undid a bulk change" },
  ],
  [
    "searchEmails",
    { working: "Searching your inbox", done: "Searched your inbox" },
  ],
  [
    "readThread",
    { working: "Reading a conversation", done: "Read a conversation" },
  ],
  ["trashThreads", { working: "Trashing threads", done: "Trashed threads" }],
  ["addLabels", { working: "Adding labels", done: "Added labels" }],
  ["removeLabels", { working: "Removing labels", done: "Removed labels" }],
  [
    "archiveThreads",
    { working: "Archiving threads", done: "Archived threads" },
  ],
  ["markThreadsRead", { working: "Marking threads", done: "Marked threads" }],
  [
    "addAutoDraftRule",
    { working: "Adding an auto-draft rule", done: "Added an auto-draft rule" },
  ],
  [
    "updateAutoDraftRule",
    {
      working: "Updating an auto-draft rule",
      done: "Updated an auto-draft rule",
    },
  ],
  [
    "removeAutoDraftRule",
    {
      working: "Removing an auto-draft rule",
      done: "Removed an auto-draft rule",
    },
  ],
  [
    "disableAutoDrafts",
    { working: "Disabling auto-drafts", done: "Disabled auto-drafts" },
  ],
]);
