import { MarkdownPromptRenderer } from "@4arch/strompt";
import type { AnyOfCredentials, IncomingTask } from "@agentjam/sdk";
import { tool, type Tool } from "ai";
import { z } from "zod";
import { BULK_LIST_SIZE, MAX_BULK_MESSAGES } from "../../bulk/constants.js";
import { BulkServices } from "../../bulk/services.js";
import type { BulkContext, BulkOwner } from "../../bulk/types.js";
import { MAX_SENT_PER_TASK } from "../../compose/constants.js";
import { ComposeServices } from "../../compose/services.js";
import { draftFieldsSchema } from "../../compose/types.js";
import {
  mailChangeSchema,
  type MailAdapter,
  type MailChangeAction,
  type MailProvider,
  type MailSearch,
} from "../../mail/types.js";
import {
  bulkGroupingSchema,
  bulkSearchSchema,
  labelsSchema,
  planIdSchema,
  threadIdsSchema,
  type MailToolName,
} from "../types.js";
import { answering, providerSearch, querySyntax } from "../utils.js";

/**
 * Builds the AI SDK tools that act on a mailbox: the tools that search, read and change single threads, the
 * tools that save and send email, and the bulk tools, which run a search over every message it matches. A bulk change is previewed, then
 * applied, and can be undone, and it is limited to the changes the task's skill makes to single threads.
 *
 * Precondition: the task's principal has connected their mail account for the task's skill.
 *
 * @param task The task the tools run for, whose principal owns the bulk plans it makes.
 * @param adapter The adapter of the mailbox the tools act on.
 * @param credentials The email account the task uses.
 * @param allowedActions The changes the task's skill may make in bulk, which its bulk plans are limited to.
 * @return Every mail tool, keyed by name.
 */
export const mailTools = (
  task: IncomingTask,
  adapter: MailAdapter,
  { option }: AnyOfCredentials<MailProvider>,
  allowedActions: MailChangeAction[],
): Record<MailToolName, Tool> => {
  let owner: Promise<BulkOwner> | undefined;

  const bulkOwner = () =>
    (owner ??= adapter.getAccountAddresses().then(({ primary }) => ({
      principal: task.principal,
      provider: option,
      emailAddress: primary,
    })));

  const bulkContext = async (): Promise<BulkContext> => ({
    adapter,
    owner: await bulkOwner(),
    allowedActions,
    signal: task.signal,
  });

  const searchOf = (search: MailSearch) => providerSearch(option, search);

  const searchEmailsRenderer = new MarkdownPromptRenderer();

  searchEmailsRenderer.section("searchEmails", (toolSection) => {
    toolSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Finds emails matching every given filter, newest first, returning summaries with their thread ids",
        );
      })
      .subsection("Input", (subsection) => {
        subsection.unorderedList(
          "The input is an object with these optional fields",
          (fields) => {
            fields
              .bullet('"text": free text to match anywhere')
              .bullet('"from": a sender name or address')
              .bullet('"to": a recipient name or address')
              .bullet(
                '"participant": a name or address that either sent or received the email',
              )
              .bullet('"subject": text to match in the subject')
              .bullet('"label": the name of a label the email has')
              .bullet(
                '"after" and "before": only emails received after or before a date, as YYYY-MM-DD',
              )
              .bullet('"limit": the most emails to return, 20 by default');
          },
        );
      });
  });

  const readThreadRenderer = new MarkdownPromptRenderer();

  readThreadRenderer.section("readThread", (toolSection) => {
    toolSection.subsection("Description", (subsection) => {
      subsection.text(
        'Reads every message of the conversation thread "threadId", oldest first',
      );
    });
  });

  const listLabelsRenderer = new MarkdownPromptRenderer();

  listLabelsRenderer.section("listLabels", (toolSection) => {
    toolSection.subsection("Description", (subsection) => {
      subsection.text("Lists the names of every label in the mailbox");
    });
  });

  const trashThreadsRenderer = new MarkdownPromptRenderer();

  trashThreadsRenderer.section("trashThreads", (toolSection) => {
    toolSection.subsection("Description", (subsection) => {
      subsection.text(
        'Moves the conversation threads "threadIds", as returned by searchEmails, to the trash',
      );
    });
  });

  const addLabelsRenderer = new MarkdownPromptRenderer();

  addLabelsRenderer.section("addLabels", (toolSection) => {
    toolSection.subsection("Description", (subsection) => {
      subsection.text(
        'Adds the labels named "labels", matched case-insensitively, to the conversation threads ' +
          '"threadIds", as returned by searchEmails. Labels that don\'t exist yet are created',
      );
    });
  });

  const removeLabelsRenderer = new MarkdownPromptRenderer();

  removeLabelsRenderer.section("removeLabels", (toolSection) => {
    toolSection.subsection("Description", (subsection) => {
      subsection.text(
        'Removes the labels named "labels", as listed by listLabels and matched case-insensitively, from ' +
          'the conversation threads "threadIds", as returned by searchEmails',
      );
    });
  });

  const archiveThreadsRenderer = new MarkdownPromptRenderer();

  archiveThreadsRenderer.section("archiveThreads", (toolSection) => {
    toolSection.subsection("Description", (subsection) => {
      subsection.text(
        'Archives the conversation threads "threadIds", as returned by searchEmails, taking them out of ' +
          "the inbox while keeping them and their labels",
      );
    });
  });

  const markThreadsReadRenderer = new MarkdownPromptRenderer();

  markThreadsReadRenderer.section("markThreadsRead", (toolSection) => {
    toolSection.subsection("Description", (subsection) => {
      subsection.text(
        'Marks every message of the conversation threads "threadIds", as returned by searchEmails, as ' +
          'read when "read" is true, or as unread when it\'s false',
      );
    });
  });

  const countEmailsRenderer = new MarkdownPromptRenderer();

  countEmailsRenderer.section("countEmails", (toolSection) => {
    toolSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Counts every email matching a query, following every page of results rather than the one page " +
            `searchEmails returns, up to ${MAX_BULK_MESSAGES} emails. It changes nothing`,
        );
      })
      .subsection("Input", (subsection) => {
        subsection.unorderedList("The input is an object with", (fields) => {
          fields
            .bullet(`"query": a search in ${querySyntax(option)}`)
            .bullet(
              'Optionally "groupBy": "sender", "domain" or "month", to also count the emails of each sender, ' +
                "sender domain or month received, largest first, with how many are unread",
            );
        });
      });
  });

  const listEmailsRenderer = new MarkdownPromptRenderer();

  listEmailsRenderer.section("listEmails", (toolSection) => {
    toolSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Lists every email matching a query, one line each: its thread id, sender, subject, date, whether " +
            "it's unread, and the start of its text. It follows every page of results rather than the one page " +
            `searchEmails returns, counts up to ${MAX_BULK_MESSAGES} matches, and lists the newest ` +
            `${BULK_LIST_SIZE} of them. It changes nothing`,
        );
      })
      .subsection("Input", (subsection) => {
        subsection.unorderedList("The input is an object with", (fields) => {
          fields.bullet(`"query": a search in ${querySyntax(option)}`);
        });
      });
  });

  const saveDraftRenderer = new MarkdownPromptRenderer();

  saveDraftRenderer.section("saveDraft", (toolSection) => {
    toolSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Saves an email in the mailbox's drafts for the user to review and send, and returns the draft's " +
            "id with the thread, subject and recipients it was saved with. Saving it sends nothing",
        );
      })
      .subsection("Input", (subsection) => {
        subsection.unorderedList("The input is an object with", (fields) => {
          fields
            .bullet(
              '"to": the recipients, each one email address. Leave it empty on a reply to address whoever ' +
                "the thread's latest email asks replies to go to",
            )
            .bullet(
              '"subject": the subject. Leave it empty on a reply to keep the thread\'s',
            )
            .bullet('"body": the email\'s text, as plain text')
            .bullet(
              'Optionally "threadId": the id of the thread the draft replies in, as searchEmails gives it. ' +
                "Without it the draft is a new email",
            );
        });
      });
  });

  const sendEmailRenderer = new MarkdownPromptRenderer();

  sendEmailRenderer.section("sendEmail", (toolSection) => {
    toolSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Sends an email from the mailbox, as a new email or as a reply in a thread, and returns the thread, " +
            "subject and recipients it was sent with. Sending can't be undone, and once one email is sent the " +
            `task can no longer be canceled. A task sends at most ${MAX_SENT_PER_TASK} emails`,
        );
      })
      .subsection("Input", (subsection) => {
        subsection.text(
          "The same fields as saveDraft. A new email needs at least one recipient",
        );
      });
  });

  const sendDraftRenderer = new MarkdownPromptRenderer();

  sendDraftRenderer.section("sendDraft", (toolSection) => {
    toolSection.subsection("Description", (subsection) => {
      subsection.text(
        'Sends the draft "draftId" as it stands, given as saveDraft returns it or as the id of a draft email ' +
          "searchEmails or readThread lists, and returns the thread, subject and recipients it was sent with. " +
          "A draft with no recipients isn't sent. Sending can't be undone, and once one email is sent the task " +
          `can no longer be canceled. A task sends at most ${MAX_SENT_PER_TASK} emails`,
      );
    });
  });

  const previewBulkChangeRenderer = new MarkdownPromptRenderer();

  previewBulkChangeRenderer.section("previewBulkChange", (toolSection) => {
    toolSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Dry-runs one change to every email matching a query, and changes nothing. It returns a plan id, how " +
            "many emails and threads match, and the newest and oldest matches, so the plan can be checked " +
            "against the request before applyBulkChange makes the change",
        );
      })
      .subsection("Input", (subsection) => {
        subsection.unorderedList("The input is an object with", (fields) => {
          fields
            .bullet(`"query": a search in ${querySyntax(option)}`)
            .bullet(
              `"change": the change to make to each match, whose "action" is one of: ${allowedActions.join(", ")}`,
            );
        });
      })
      .subsection("Limits", (subsection) => {
        subsection.unorderedList("A plan", (limits) => {
          limits
            .bullet(
              `Covers at most ${MAX_BULK_MESSAGES} emails, the newest ones, and reports "capped" when more match`,
            )
            .bullet(
              "Changes the matching emails, not the rest of their threads",
            )
            .bullet(
              "Never changes a draft, and never sends or deletes anything",
            );
        });
      });
  });

  const applyBulkChangeRenderer = new MarkdownPromptRenderer();

  applyBulkChangeRenderer.section("applyBulkChange", (toolSection) => {
    toolSection.subsection("Description", (subsection) => {
      subsection.text(
        'Makes the change of the plan "planId" to exactly the emails its dry run matched, and to no email that ' +
          "arrived since. It records how to undo the change, and returns how many emails it changed, how many " +
          "were already that way, and how many are drafts or are gone. A plan is applied once, within a day of " +
          "its dry run",
      );
    });
  });

  const undoBulkChangeRenderer = new MarkdownPromptRenderer();

  undoBulkChangeRenderer.section("undoBulkChange", (toolSection) => {
    toolSection.subsection("Description", (subsection) => {
      subsection.text(
        'Reverses the applied plan "planId", putting every email it changed back in the folder, read state ' +
          "and labels it had before",
      );
    });
  });

  const listBulkChangesRenderer = new MarkdownPromptRenderer();

  listBulkChangesRenderer.section("listBulkChanges", (toolSection) => {
    toolSection.subsection("Description", (subsection) => {
      subsection.text(
        "Lists the user's most recent bulk plans on this mailbox, newest first, with each one's id, query, " +
          "change, status and counts, to find the plan a request to apply or undo refers to",
      );
    });
  });

  return {
    searchEmails: tool({
      description: searchEmailsRenderer.render(),
      inputSchema: z.object({
        text: z.string().optional(),
        from: z.string().optional(),
        to: z.string().optional(),
        participant: z.string().optional(),
        subject: z.string().optional(),
        label: z.string().optional(),
        after: z.iso.date().optional(),
        before: z.iso.date().optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      execute: async ({ after, before, limit = 20, ...filters }) => {
        const messages = await adapter.searchMessages({
          ...filters,
          after: after === undefined ? undefined : new Date(after),
          before: before === undefined ? undefined : new Date(before),
          limit,
        });

        return JSON.stringify(messages);
      },
    }),
    readThread: tool({
      description: readThreadRenderer.render(),
      inputSchema: z.object({ threadId: z.string() }),
      execute: async ({ threadId }) =>
        JSON.stringify(await adapter.getThread(threadId)),
    }),
    listLabels: tool({
      description: listLabelsRenderer.render(),
      inputSchema: z.object({}),
      execute: async () => JSON.stringify(await adapter.listLabels()),
    }),
    trashThreads: tool({
      description: trashThreadsRenderer.render(),
      inputSchema: z.object({ threadIds: threadIdsSchema }),
      execute: async ({ threadIds }) => {
        await Promise.all(threadIds.map((id) => adapter.trashThread(id)));

        return `Trashed ${threadIds.length} thread(s)`;
      },
    }),
    addLabels: tool({
      description: addLabelsRenderer.render(),
      inputSchema: z.object({
        threadIds: threadIdsSchema,
        labels: labelsSchema,
      }),
      execute: async ({ threadIds, labels }) => {
        await Promise.all(threadIds.map((id) => adapter.addLabels(id, labels)));

        return `Labeled ${threadIds.length} thread(s)`;
      },
    }),
    removeLabels: tool({
      description: removeLabelsRenderer.render(),
      inputSchema: z.object({
        threadIds: threadIdsSchema,
        labels: labelsSchema,
      }),
      execute: async ({ threadIds, labels }) => {
        await Promise.all(
          threadIds.map((id) => adapter.removeLabels(id, labels)),
        );

        return `Unlabeled ${threadIds.length} thread(s)`;
      },
    }),
    archiveThreads: tool({
      description: archiveThreadsRenderer.render(),
      inputSchema: z.object({ threadIds: threadIdsSchema }),
      execute: async ({ threadIds }) => {
        await Promise.all(threadIds.map((id) => adapter.archiveThread(id)));

        return `Archived ${threadIds.length} thread(s)`;
      },
    }),
    markThreadsRead: tool({
      description: markThreadsReadRenderer.render(),
      inputSchema: z.object({ threadIds: threadIdsSchema, read: z.boolean() }),
      execute: async ({ threadIds, read }) => {
        await Promise.all(
          threadIds.map((id) => adapter.markThreadRead(id, read)),
        );

        return `Marked ${threadIds.length} thread(s) ${read ? "read" : "unread"}`;
      },
    }),
    countEmails: tool({
      description: countEmailsRenderer.render(),
      inputSchema: bulkSearchSchema.extend({
        groupBy: bulkGroupingSchema.optional(),
      }),
      execute: async ({ groupBy, ...search }) =>
        answering(async () =>
          BulkServices.tally(await bulkContext(), searchOf(search), groupBy),
        ),
    }),
    listEmails: tool({
      description: listEmailsRenderer.render(),
      inputSchema: bulkSearchSchema,
      execute: async (search) =>
        answering(async () =>
          BulkServices.list({ adapter, signal: task.signal }, searchOf(search)),
        ),
    }),
    saveDraft: tool({
      description: saveDraftRenderer.render(),
      inputSchema: draftFieldsSchema,
      execute: async (fields) =>
        answering(async () => ComposeServices.saveDraft(task, adapter, fields)),
    }),
    sendEmail: tool({
      description: sendEmailRenderer.render(),
      inputSchema: draftFieldsSchema,
      execute: async (fields) =>
        answering(async () => ComposeServices.sendEmail(task, adapter, fields)),
    }),
    sendDraft: tool({
      description: sendDraftRenderer.render(),
      inputSchema: z.object({ draftId: z.string().min(1) }),
      execute: async ({ draftId }) =>
        answering(async () =>
          ComposeServices.sendDraft(task, adapter, draftId),
        ),
    }),
    previewBulkChange: tool({
      description: previewBulkChangeRenderer.render(),
      inputSchema: bulkSearchSchema.extend({ change: mailChangeSchema }),
      execute: async ({ change, ...search }) =>
        answering(async () =>
          BulkServices.preview(await bulkContext(), searchOf(search), change),
        ),
    }),
    applyBulkChange: tool({
      description: applyBulkChangeRenderer.render(),
      inputSchema: z.object({ planId: planIdSchema }),
      execute: async ({ planId }) =>
        answering(async () => BulkServices.apply(await bulkContext(), planId)),
    }),
    undoBulkChange: tool({
      description: undoBulkChangeRenderer.render(),
      inputSchema: z.object({ planId: planIdSchema }),
      execute: async ({ planId }) =>
        answering(async () => BulkServices.undo(await bulkContext(), planId)),
    }),
    listBulkChanges: tool({
      description: listBulkChangesRenderer.render(),
      inputSchema: z.object({}),
      execute: async () =>
        answering(async () => BulkServices.recent(await bulkContext())),
    }),
  };
};
