import { MarkdownPromptRenderer } from "@4arch/strompt";
import type { AnyOfCredentials, IncomingTask } from "@agentjam/sdk";
import { tool, type LanguageModel, type Tool } from "ai";
import {
  EVENTS_ARTIFACT_NAME,
  INVOICES_ARTIFACT_NAME,
  MAX_EXTRACT_MESSAGES,
} from "../../extract/constants.js";
import { ExtractServices } from "../../extract/services.js";
import { MAX_FOLLOW_UP_THREADS } from "../../followUp/constants.js";
import { FollowUpServices } from "../../followUp/services.js";
import type {
  MailAdapter,
  MailProvider,
  MailSearch,
} from "../../mail/types.js";
import { SubscriptionServices } from "../../subscriptions/services.js";
import { bulkSearchSchema, type ReportToolName } from "../types.js";
import {
  answering,
  providerSearch,
  querySyntax,
  sentMailSearch,
} from "../utils.js";

/**
 * Builds the AI SDK tools that work a whole search's matches into one answer: the threads still waiting
 * for a reply, the mailing lists and how to leave them, and the invoices and events read into files. Each
 * follows every page of matches on the host, and none changes the mailbox or opens a link.
 *
 * Precondition: the task's principal has connected their mail account for the task's skill.
 *
 * @param task The task the tools run for, which the extractions deliver their files and bill each email's reading to.
 * @param adapter The adapter of the mailbox the tools read.
 * @param credentials The email account the task uses.
 * @param model The model the extractions read each email with.
 * @return Every report tool, keyed by name.
 */
export const reportTools = (
  task: IncomingTask,
  adapter: MailAdapter,
  { option }: AnyOfCredentials<MailProvider>,
  model: LanguageModel,
): Record<ReportToolName, Tool> => {
  const readContext = { adapter, signal: task.signal };
  const extractContext = { task, adapter, model };

  const searchOf = (search: MailSearch) => providerSearch(option, search);

  const findUnansweredRenderer = new MarkdownPromptRenderer();

  findUnansweredRenderer.section("findUnanswered", (toolSection) => {
    toolSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Finds the conversations still waiting for an answer among the emails matching a query: the ones " +
            "whose latest email the user sent, to someone else. It follows every page of matches, checks up to " +
            `${MAX_FOLLOW_UP_THREADS} threads, and returns each unanswered one's thread id, subject, ` +
            "recipients and how many days it has waited, longest first. It changes nothing",
        );
      })
      .subsection("Input", (subsection) => {
        subsection.unorderedList("The input is an object with", (fields) => {
          fields.bullet(
            `"query": a search choosing the user's sent emails to check, in ${querySyntax(option)}. ` +
              `The user's sent email is ${sentMailSearch(option)}`,
          );
        });
      });
  });

  const listSubscriptionsRenderer = new MarkdownPromptRenderer();

  listSubscriptionsRenderer.section("listSubscriptions", (toolSection) => {
    toolSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Finds the mailing lists among the emails matching a query, by the List-Unsubscribe header a list's " +
            "emails carry. It follows every page of matches and returns each sender with how many emails it " +
            "sent, how many are unread, the newest and oldest, and how its newest email says to unsubscribe: " +
            'web links, and the address and subject of an email to send. "oneClick" says the first link ' +
            "unsubscribes as soon as it's opened. It changes nothing and opens no link",
        );
      })
      .subsection("Input", (subsection) => {
        subsection.unorderedList("The input is an object with", (fields) => {
          fields.bullet(`"query": a search in ${querySyntax(option)}`);
        });
      });
  });

  const extractInvoicesRenderer = new MarkdownPromptRenderer();

  extractInvoicesRenderer.section("extractInvoices", (toolSection) => {
    toolSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Reads every email matching a query for invoices, bills and receipts, and delivers them to the user " +
            `as ${INVOICES_ARTIFACT_NAME}, one row each: date, vendor, number, due date, currency, total, tax ` +
            "and status, with the email each came from. It follows every page of matches and reads up to " +
            `${MAX_EXTRACT_MESSAGES} emails, from their text and not their attachments. It returns how many ` +
            "emails it read, how many invoices it found, their totals by currency and the first rows. Calling " +
            "it again replaces the file. It changes nothing in the mailbox",
        );
      })
      .subsection("Input", (subsection) => {
        subsection.unorderedList("The input is an object with", (fields) => {
          fields.bullet(
            `"query": a search choosing the emails to read, in ${querySyntax(option)}`,
          );
        });
      });
  });

  const extractEventsRenderer = new MarkdownPromptRenderer();

  extractEventsRenderer.section("extractEvents", (toolSection) => {
    toolSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Reads every email matching a query for dated events, such as meetings, bookings, flights and " +
            `deadlines, and delivers them to the user as ${EVENTS_ARTIFACT_NAME}, a calendar file they import. ` +
            `It follows every page of matches and reads up to ${MAX_EXTRACT_MESSAGES} emails, from their text ` +
            "and not their attachments. It returns how many emails it read, how many events it found and the " +
            "first of them. Calling it again replaces the file. It changes nothing in the mailbox, and adds " +
            "nothing to a calendar",
        );
      })
      .subsection("Input", (subsection) => {
        subsection.unorderedList("The input is an object with", (fields) => {
          fields.bullet(
            `"query": a search choosing the emails to read, in ${querySyntax(option)}`,
          );
        });
      });
  });

  return {
    findUnanswered: tool({
      description: findUnansweredRenderer.render(),
      inputSchema: bulkSearchSchema,
      execute: async (search) =>
        answering(() =>
          FollowUpServices.unanswered(readContext, searchOf(search)),
        ),
    }),
    listSubscriptions: tool({
      description: listSubscriptionsRenderer.render(),
      inputSchema: bulkSearchSchema,
      execute: async (search) =>
        answering(() =>
          SubscriptionServices.list(readContext, searchOf(search)),
        ),
    }),
    extractInvoices: tool({
      description: extractInvoicesRenderer.render(),
      inputSchema: bulkSearchSchema,
      execute: async (search) =>
        answering(() =>
          ExtractServices.invoices(extractContext, searchOf(search)),
        ),
    }),
    extractEvents: tool({
      description: extractEventsRenderer.render(),
      inputSchema: bulkSearchSchema,
      execute: async (search) =>
        answering(() =>
          ExtractServices.events(extractContext, searchOf(search)),
        ),
    }),
  };
};
