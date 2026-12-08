import type { Clock } from "@agentjam/lib-harness";
import type { ObjectOutput } from "@agentjam/lib-models";
import type { IncomingTask } from "@agentjam/sdk";
import type { LanguageModel } from "ai";
import { z } from "zod";
import type { MailAdapter, MailMessage } from "../mail/types.js";
import { INVOICE_STATUSES } from "./constants.js";

export const invoiceSchema = z.object({
  vendor: z.string().describe("Who issued the invoice or took the payment"),
  invoiceNumber: z
    .string()
    .nullable()
    .describe(
      "The invoice, order or receipt number, or null when the email gives none",
    ),
  invoiceDate: z
    .string()
    .nullable()
    .describe(
      "The date on the invoice, as YYYY-MM-DD, or null when the email doesn't say",
    ),
  dueDate: z
    .string()
    .nullable()
    .describe(
      "The date payment is due, as YYYY-MM-DD, or null when the email doesn't say",
    ),
  currency: z
    .string()
    .nullable()
    .describe(
      "The total's three-letter ISO 4217 currency code, such as USD or EUR, or null when the email doesn't make it clear",
    ),
  total: z
    .number()
    .nullable()
    .describe(
      "The total charged, tax included, as a number without a currency sign, or null when the email states none",
    ),
  tax: z
    .number()
    .nullable()
    .describe(
      "The tax included in the total, or null when the email states none",
    ),
  status: z
    .enum(INVOICE_STATUSES)
    .describe(
      "paid for a receipt or a paid invoice, due when payment is still owed, and unknown otherwise",
    ),
});

export const invoicesSchema = z.object({
  invoices: z
    .array(invoiceSchema)
    .describe(
      "Each invoice, bill or receipt for a payment the email is. Empty when it's none of them",
    ),
});

export const calendarEventSchema = z.object({
  title: z.string().describe("What the event is, in a few words"),
  start: z
    .string()
    .describe(
      "When it starts: YYYY-MM-DD for an event the email gives no time for, or YYYY-MM-DDTHH:MM in the local time the email states",
    ),
  end: z
    .string()
    .nullable()
    .describe(
      "When it ends, written the same way as start, or null when the email doesn't say",
    ),
  timeZone: z
    .string()
    .nullable()
    .describe(
      "The IANA time zone the times are in, such as Europe/Berlin, when the email names one or names a place that settles it, and null otherwise",
    ),
  location: z
    .string()
    .nullable()
    .describe(
      "Where it is: an address, a place or a meeting link, or null when the email doesn't say",
    ),
  notes: z
    .string()
    .nullable()
    .describe(
      "One or two sentences worth having on the day, such as a booking reference, or null",
    ),
});

export const calendarEventsSchema = z.object({
  events: z
    .array(calendarEventSchema)
    .describe(
      "Each dated event the email sets for its reader. Empty when it sets none",
    ),
});

export type Invoice = z.infer<typeof invoiceSchema>;

export type CalendarEvent = z.infer<typeof calendarEventSchema>;

/** What an extraction runs for: the task it reports and bills each email's reading to, the mailbox it reads, and the model it reads with. */
export interface ExtractContext {
  task: Pick<IncomingTask, "deliver" | "step" | "signal" | "incrementCost">;
  adapter: MailAdapter;
  model: LanguageModel;
}

/** What a model is asked to find in one email. */
export interface Extraction<Value> {
  /** What the found object is called in what is sent back to the model, such as "invoices". */
  noun: string;
  schema: z.ZodType<Value>;
  /** How the model returns the object, which `instructions` tells it. */
  output: ObjectOutput;
  instructions: string;
  /** What else is wrong with an object its schema accepts. */
  problems: (value: Value) => string[];
}

/** What one extraction's readings share: its budget, and the emails that couldn't be read. */
export interface ExtractRun {
  clock: Clock;
  failures: ExtractFailure[];
}

export interface ExtractedEmail<Value> {
  email: MailMessage;
  value: Value;
}

/** An email nothing could be read from, with why. */
export interface ExtractFailure {
  subject: string;
  reason: string;
}

/** How far an extraction got through the emails its search matched. */
export interface ExtractCounts {
  matched: number;
  capped: boolean;
  emailsRead: number;
  /** The emails left unread because the extraction ran out of time or budget. */
  emailsSkipped: number;
  emailsFailed: number;
  /** Why the first few failed emails couldn't be read. */
  failures: ExtractFailure[];
}

export interface ExtractReading<Value> extends ExtractCounts {
  found: ExtractedEmail<Value>[];
}

export interface InvoiceRow {
  email: MailMessage;
  invoice: Invoice;
}

export interface EventRow {
  email: MailMessage;
  event: CalendarEvent;
  /** The event's place among its email's events, which keeps its calendar id the same on every run. */
  index: number;
}

export interface CurrencyTotal {
  currency: string;
  total: number;
  invoices: number;
}

export interface InvoiceOutcome extends ExtractCounts {
  invoices: number;
  totals: CurrencyTotal[];
  /** The name of the delivered file, or nothing when no invoice was found. */
  artifact: string | undefined;
  sample: Invoice[];
}

export interface EventOutcome extends ExtractCounts {
  events: number;
  /** The name of the delivered file, or nothing when no event was found. */
  artifact: string | undefined;
  sample: CalendarEvent[];
}
