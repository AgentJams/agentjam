import type { Budget } from "@agentjam/lib-harness";

export const MAX_EXTRACT_MESSAGES = 200;

export const EXTRACT_CONCURRENCY = 4;

export const EXTRACT_MAX_DRAFTS = 2;

// WARNING: each email is a model call the requester pays for, at the rates of the model the operator set, so
// this caps what one extraction adds to a task's bill. It leaves the default model about a cent an email
// for every email a run reads, and scales with the operator's model, so every model reads as many.
export const EXTRACT_BUDGET: Budget = {
  targetMs: 5 * 60 * 1000,
  ceilingMs: 10 * 60 * 1000,
  maxCents: 200,
  pricedAt: "gpt-6.1-sol",
};

export const EXTRACT_PREVIEW_ROWS = 5;

export const EXTRACT_MAX_FAILURES = 3;

export const INVOICES_ARTIFACT_NAME = "invoices.csv";

export const INVOICES_ARTIFACT_KEY = "invoices";

export const EVENTS_ARTIFACT_NAME = "events.ics";

export const EVENTS_ARTIFACT_KEY = "events";

export const INVOICE_STATUSES = ["paid", "due", "unknown"] as const;

export const INVOICE_COLUMNS = [
  "invoice_date",
  "vendor",
  "invoice_number",
  "due_date",
  "currency",
  "total",
  "tax",
  "status",
  "email_from",
  "email_subject",
  "email_date",
  "thread_id",
] as const;

// INVARIANT: a spreadsheet runs a cell that starts with one of these as a formula, so a text cell that does
// is written with a leading apostrophe.
export const CSV_FORMULA_START = /^[=+\-@\t\r]/;

export const ICS_PRODUCT_ID = "-//AgentJam//Mail Agent//EN";

export const ICS_UID_DOMAIN = "mail.agentjam.com";

// INVARIANT: RFC 5545 folds a content line longer than this many octets.
export const ICS_LINE_OCTETS = 75;

export const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;

export const CALENDAR_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
