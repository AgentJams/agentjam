import { AgentDeclinedError } from "@agentjam/sdk";
import {
  MAX_BODY_CHARACTERS,
  OUTLOOK_ARCHIVE_FOLDER,
  OUTLOOK_DRAFT_FIELDS,
  OUTLOOK_MESSAGE_FIELDS,
  OUTLOOK_REPLY_FIELDS,
  OUTLOOK_SEARCH_PAGE_SIZE,
  OUTLOOK_STATE_FIELDS,
  OUTLOOK_SUMMARY_FIELDS,
  OUTLOOK_TRASH_FOLDER,
} from "../constants.js";
import type {
  AnsweredEmail,
  GraphCategory,
  GraphFolderIds,
  GraphMessage,
  GraphPatch,
  GraphUser,
  MailAccountAddresses,
  MailAdapter,
  MailChange,
  MailDraft,
  MailMatchPage,
  MailMessage,
  MailMessageState,
  MailMessageSummary,
  MailReversal,
  MailSearch,
  MailSearchCriteria,
  MailThread,
  SavedDraft,
} from "../types.js";
import {
  addressedReply,
  graphAddresses,
  graphFilterValue,
  graphHeader,
  graphRecipients,
  hasStatus,
  isMessageId,
  kqlDate,
  kqlValue,
  sameLabel,
  withAngleBrackets,
} from "../utils.js";
import { GraphClient } from "./graphClient.js";

const toKql = ({
  text,
  from,
  to,
  participant,
  subject,
  label,
  after,
  before,
}: MailSearchCriteria) =>
  [
    text,
    from && `from:${kqlValue(from)}`,
    to && `to:${kqlValue(to)}`,
    participant && `participants:${kqlValue(participant)}`,
    subject && `subject:${kqlValue(subject)}`,
    label && `category:${kqlValue(label)}`,
    after && `received>=${kqlDate(after)}`,
    before && `received<${kqlDate(before)}`,
  ]
    .filter(Boolean)
    .join(" ");

const toSummary = (message: GraphMessage): MailMessageSummary => ({
  id: message.id,
  threadId: message.conversationId,
  from: graphAddresses(message.from ? [message.from] : []),
  to: graphAddresses(message.toRecipients),
  subject: message.subject ?? "",
  date: message.receivedDateTime,
  labels: message.categories ?? [],
  snippet: message.bodyPreview ?? "",
  draft: message.isDraft ?? false,
});

const toState = (
  message: GraphMessage,
  folders: GraphFolderIds,
): MailMessageState => ({
  ...toSummary(message),
  folder: message.parentFolderId ?? "",
  inInbox: message.parentFolderId === folders.inbox,
  inTrash: message.parentFolderId === folders.trash,
  read: message.isRead ?? false,
  ownerLabels: message.categories ?? [],
  unsubscribe: graphHeader(message.internetMessageHeaders, "List-Unsubscribe"),
  unsubscribePost: graphHeader(
    message.internetMessageHeaders,
    "List-Unsubscribe-Post",
  ),
});

const withLabels = (categories: string[], added: string[]) => [
  ...categories,
  ...added.filter(
    (name) => !categories.some((category) => sameLabel(category, name)),
  ),
];

const withoutLabels = (categories: string[], removed: string[]) =>
  categories.filter(
    (category) => !removed.some((name) => sameLabel(category, name)),
  );

const toAnswered = (message: GraphMessage): AnsweredEmail => ({
  id: message.id,
  subject: message.subject ?? "",
  from: graphAddresses(message.from ? [message.from] : []),
  replyTo: graphAddresses(message.replyTo),
  to: graphAddresses(message.toRecipients),
});

const toGraphDraft = ({ to, subject, body }: MailDraft) => ({
  subject,
  body: { contentType: "text", content: body },
  toRecipients: graphRecipients(to),
});

const toMessage = (message: GraphMessage): MailMessage => ({
  ...toSummary(message),
  cc: graphAddresses(message.ccRecipients),
  body: (message.body?.content ?? message.bodyPreview ?? "").slice(
    0,
    MAX_BODY_CHARACTERS,
  ),
});

/**
 * Acts on an Outlook mailbox through Microsoft Graph. A thread is a Graph conversation, and labels are Outlook
 * categories, which the adapter adds to the mailbox's category list when a thread is first labeled with one.
 * Search results come back newest first, but Graph's search ranks before it limits, so the limit is approximate.
 */
export class OutlookAdapter implements MailAdapter {
  private readonly client: GraphClient;
  private folders: Promise<GraphFolderIds> | undefined;

  public constructor(accessToken: string, rootUrl?: string) {
    this.client = new GraphClient(accessToken, rootUrl);
  }

  public async getAccountAddresses(): Promise<MailAccountAddresses> {
    const user = await this.client.get<GraphUser>("/me", {
      $select: "mail,userPrincipalName,proxyAddresses",
    });

    const primary = (user.mail ?? user.userPrincipalName).toLowerCase();

    const aliases = (user.proxyAddresses ?? [])
      .filter((address) => /^smtp:/i.test(address))
      .map((address) => address.slice("smtp:".length).toLowerCase());

    return { primary, all: [...new Set([primary, ...aliases])] };
  }

  public async searchMessages(criteria: MailSearchCriteria) {
    const search = toKql(criteria);

    const { value } = await this.client.get<{ value: GraphMessage[] }>(
      "/me/messages",
      {
        $select: OUTLOOK_SUMMARY_FIELDS.join(","),
        $top: String(criteria.limit),
        ...(search === ""
          ? { $orderby: "receivedDateTime desc" }
          : { $search: `"${search}"` }),
      },
    );

    return value
      .toSorted(
        (first, second) =>
          Date.parse(second.receivedDateTime) -
          Date.parse(first.receivedDateTime),
      )
      .map(toSummary);
  }

  public async getThread(threadId: string): Promise<MailThread> {
    const messages = await this.conversation(threadId, OUTLOOK_MESSAGE_FIELDS);

    return { id: threadId, messages: messages.map(toMessage) };
  }

  public async listLabels() {
    const categories = await this.categories();

    return categories.map(({ displayName }) => displayName);
  }

  public async trashThread(threadId: string) {
    await this.moveConversation(threadId, "deleteditems");
  }

  public async archiveThread(threadId: string) {
    const { id: inboxId } = await this.client.get<{ id: string }>(
      "/me/mailFolders/inbox",
      { $select: "id" },
    );

    await this.moveConversation(
      threadId,
      "archive",
      (message) => message.parentFolderId === inboxId,
    );
  }

  public async markThreadRead(threadId: string, read: boolean) {
    const messages = await this.conversation(threadId, ["id", "isRead"]);

    await this.client.batch(
      messages
        .filter(({ isRead }) => isRead !== read)
        .map(({ id }) => ({
          method: "PATCH",
          url: `/me/messages/${id}`,
          body: { isRead: read },
        })),
    );
  }

  public async addLabels(threadId: string, labelNames: string[]) {
    const names = await this.categoryNamesCreating(labelNames);
    const messages = await this.conversation(threadId, ["id", "categories"]);

    await this.recategorize(messages, (categories) => [
      ...new Set([...categories, ...names]),
    ]);
  }

  public async labelMessage(messageId: string, labelNames: string[]) {
    const value = await this.messagesWithId(messageId, ["id", "categories"]);

    if (value.length === 0) {
      return false;
    }

    const names = await this.categoryNamesCreating(labelNames);

    await this.recategorize(value, (categories) => [
      ...new Set([...categories, ...names]),
    ]);

    return true;
  }

  public async removeLabels(threadId: string, labelNames: string[]) {
    const names = this.categoryNames(await this.categories(), labelNames);
    const removed = new Set(names.map((name) => name.toLowerCase()));
    const messages = await this.conversation(threadId, ["id", "categories"]);

    await this.recategorize(messages, (categories) =>
      categories.filter((category) => !removed.has(category.toLowerCase())),
    );
  }

  public async createDraft(draft: MailDraft) {
    if (draft.threadId === undefined) {
      const { id } = await this.client.post<GraphMessage>(
        "/me/messages",
        toGraphDraft(draft),
      );

      return id;
    }

    const answered = await this.answeredEmail(draft.threadId);
    const { all } = await this.getAccountAddresses();

    // WARNING: Graph's createReply files the draft in the conversation and sets its reply headers, which a
    // message created on its own can't be given, so the reply is created empty and then filled in.
    const { id } = await this.client.post<GraphMessage>(
      `/me/messages/${answered.id}/createReply`,
    );

    await this.client.patch(
      `/me/messages/${id}`,
      toGraphDraft({ ...draft, ...addressedReply(draft, answered, all) }),
    );

    return id;
  }

  /** {@inheritDoc MailAdapter.readDraft} */
  public async readDraft(draftId: string): Promise<SavedDraft> {
    const message = await this.client
      .get<GraphMessage>(`/me/messages/${encodeURIComponent(draftId)}`, {
        $select: OUTLOOK_DRAFT_FIELDS.join(","),
      })
      .catch((error: unknown) => {
        if (hasStatus(error, 404)) {
          return undefined;
        }

        throw error;
      });

    if (message?.isDraft !== true) {
      throw new AgentDeclinedError(
        `The mailbox has no draft with the id ${draftId}`,
      );
    }

    const recipients = [
      ...(message.toRecipients ?? []),
      ...(message.ccRecipients ?? []),
      ...(message.bccRecipients ?? []),
    ];

    return {
      id: message.id,
      threadId: message.conversationId,
      subject: message.subject ?? "",
      recipients: recipients.flatMap(({ emailAddress: { address } }) =>
        address ? [address] : [],
      ),
    };
  }

  public async sendDraft(draftId: string) {
    await this.client.act(`/me/messages/${encodeURIComponent(draftId)}/send`);
  }

  public async searchPage(
    { query, folder }: MailSearch,
    pageToken?: string,
  ): Promise<MailMatchPage> {
    const { items, nextLink } =
      pageToken === undefined
        ? await this.client.page(
            folder === undefined
              ? "/me/messages"
              : `/me/mailFolders/${folder}/messages`,
            {
              $search: `"${query.replaceAll('"', '\\"')}"`,
              $select: "id,conversationId",
              $top: String(OUTLOOK_SEARCH_PAGE_SIZE),
            },
          )
        : await this.client.page(pageToken);

    return {
      matches: items.map(({ id, conversationId }) => ({
        id,
        threadId: conversationId,
      })),
      nextPageToken: nextLink,
    };
  }

  public async describeMessages(messageIds: string[]) {
    const folders = await this.folderIds();

    const responses = await this.client.batch(
      messageIds.map((id) => ({
        method: "GET",
        url: `/me/messages/${id}?$select=${OUTLOOK_STATE_FIELDS.join(",")}`,
      })),
      [404],
    );

    return responses
      .filter(({ status }) => status < 400)
      .map(({ body }) => toState(body as GraphMessage, folders));
  }

  public async readMessages(messageIds: string[]) {
    const responses = await this.client.batch(
      messageIds.map((id) => ({
        method: "GET",
        url: `/me/messages/${id}?$select=${OUTLOOK_MESSAGE_FIELDS.join(",")}`,
      })),
      [404],
    );

    return responses
      .filter(({ status }) => status < 400)
      .map(({ body }) => toMessage(body as GraphMessage));
  }

  public async describeThread(threadId: string) {
    const messages = await this.conversation(threadId, OUTLOOK_SUMMARY_FIELDS);

    return messages.map(toSummary);
  }

  /** {@inheritDoc MailAdapter.changeMessages} */
  public async changeMessages(
    messages: MailMessageState[],
    change: MailChange,
  ) {
    switch (change.action) {
      case "trash":
        return this.moveMessages(messages, OUTLOOK_TRASH_FOLDER);

      case "archive":
        return this.moveMessages(messages, OUTLOOK_ARCHIVE_FOLDER);

      case "markRead":
        return this.patchMessages(
          messages.map(({ id }) => ({ id, body: { isRead: change.read } })),
        );

      case "addLabels": {
        const names = await this.categoryNamesCreating(change.labels);

        return this.patchMessages(
          messages.map(({ id, labels }) => ({
            id,
            body: { categories: withLabels(labels, names) },
          })),
        );
      }

      case "removeLabels": {
        const names = this.categoryNames(
          await this.categories(),
          change.labels,
        );

        return this.patchMessages(
          messages.map(({ id, labels }) => ({
            id,
            body: { categories: withoutLabels(labels, names) },
          })),
        );
      }

      default: {
        const unknown: never = change;

        throw new Error(`Unknown change: ${JSON.stringify(unknown)}`);
      }
    }
  }

  /** {@inheritDoc MailAdapter.restoreMessages} */
  public async restoreMessages(reversals: MailReversal[]) {
    await this.client.batch(
      reversals.flatMap(({ messageId, folder }) =>
        folder === undefined
          ? []
          : [
              {
                method: "POST" as const,
                url: `/me/messages/${messageId}/move`,
                body: { destinationId: folder },
              },
            ],
      ),
      [404],
    );

    await this.categoryNamesCreating([
      ...new Set(reversals.flatMap(({ addLabels = [] }) => addLabels)),
    ]);

    // INVARIANT: labels are restored onto the categories each message has now, so a label the owner
    // added since the change is kept.
    const current = await this.describeMessages(
      reversals
        .filter(
          ({ addLabels, removeLabels }) =>
            addLabels !== undefined || removeLabels !== undefined,
        )
        .map(({ messageId }) => messageId),
    );

    const categoriesById = new Map(
      current.map(({ id, labels }) => [id, labels]),
    );

    await this.patchMessages(
      reversals.map(
        ({ messageId, read, addLabels = [], removeLabels = [] }) => {
          const categories = categoriesById.get(messageId);

          return {
            id: messageId,
            body: {
              ...(read !== undefined && { isRead: read }),
              ...(categories !== undefined && {
                categories: withoutLabels(
                  withLabels(categories, addLabels),
                  removeLabels,
                ),
              }),
            },
          };
        },
      ),
    );
  }

  private async moveMessages(
    messages: MailMessageState[],
    destinationId: string,
  ) {
    await this.client.batch(
      messages.map(({ id }) => ({
        method: "POST",
        url: `/me/messages/${id}/move`,
        body: { destinationId },
      })),
      [404],
    );
  }

  private async patchMessages(patches: GraphPatch[]) {
    await this.client.batch(
      patches
        .filter(({ body }) => Object.keys(body).length > 0)
        .map(({ id, body }) => ({
          method: "PATCH",
          url: `/me/messages/${id}`,
          body,
        })),
      [404],
    );
  }

  private folderIds() {
    this.folders ??= Promise.all(
      ["inbox", OUTLOOK_TRASH_FOLDER].map((folder) =>
        this.client.get<{ id: string }>(`/me/mailFolders/${folder}`, {
          $select: "id",
        }),
      ),
    ).then(([inbox, trash]) => ({ inbox: inbox!.id, trash: trash!.id }));

    return this.folders;
  }

  private async answeredEmail(threadId: string) {
    const messages = isMessageId(threadId)
      ? await this.messagesWithId(threadId, OUTLOOK_REPLY_FIELDS)
      : await this.conversation(threadId, OUTLOOK_REPLY_FIELDS);

    const answered = messages.findLast(({ isDraft }) => !isDraft);

    if (answered === undefined) {
      throw new AgentDeclinedError(
        `The mailbox has no email to reply to in a thread with the id ${threadId}`,
      );
    }

    return toAnswered(answered);
  }

  private async messagesWithId(messageId: string, fields: string[]) {
    const { value } = await this.client.get<{ value: GraphMessage[] }>(
      "/me/messages",
      {
        $filter: `internetMessageId eq ${graphFilterValue(withAngleBrackets(messageId))}`,
        $select: fields.join(","),
      },
    );

    return value;
  }

  private async conversation(threadId: string, fields: string[]) {
    const { items } = await this.client.allPages("/me/messages", {
      $filter: `conversationId eq ${graphFilterValue(threadId)}`,
      $select: [...new Set(["receivedDateTime", ...fields])].join(","),
    });

    return items.toSorted(
      (first, second) =>
        Date.parse(first.receivedDateTime) -
        Date.parse(second.receivedDateTime),
    );
  }

  private async moveConversation(
    threadId: string,
    destinationId: string,
    isMoved: (message: GraphMessage) => boolean = () => true,
  ) {
    const messages = await this.conversation(threadId, [
      "id",
      "parentFolderId",
    ]);

    await this.client.batch(
      messages.filter(isMoved).map(({ id }) => ({
        method: "POST",
        url: `/me/messages/${id}/move`,
        body: { destinationId },
      })),
    );
  }

  private async recategorize(
    messages: GraphMessage[],
    change: (categories: string[]) => string[],
  ) {
    const changes = messages.map(({ id, categories = [] }) => ({
      id,
      categories,
      changed: change(categories),
    }));

    await this.client.batch(
      changes
        .filter(
          ({ categories, changed }) => changed.length !== categories.length,
        )
        .map(({ id, changed }) => ({
          method: "PATCH",
          url: `/me/messages/${id}`,
          body: { categories: changed },
        })),
    );
  }

  private async categories() {
    const { value } = await this.client.get<{ value: GraphCategory[] }>(
      "/me/outlook/masterCategories",
    );

    return value;
  }

  private categoryNames(categories: GraphCategory[], labelNames: string[]) {
    return labelNames.map((name) => {
      const category = categories.find(
        ({ displayName }) => displayName.toLowerCase() === name.toLowerCase(),
      );

      if (category === undefined) {
        throw new Error(`No label named "${name}" exists in the mailbox`);
      }

      return category.displayName;
    });
  }

  private async categoryNamesCreating(labelNames: string[]) {
    const categories = await this.categories();

    return Promise.all(
      labelNames.map(async (name) => {
        const existing = categories.find(
          ({ displayName }) => displayName.toLowerCase() === name.toLowerCase(),
        );

        return existing?.displayName ?? (await this.createCategory(name));
      }),
    );
  }

  private async createCategory(name: string) {
    try {
      const { displayName } = await this.client.post<GraphCategory>(
        "/me/outlook/masterCategories",
        { displayName: name, color: "preset0" },
      );

      return displayName;
    } catch (error) {
      // WARNING: runs for emails that arrive together can create the same new category at once, and Graph
      // rejects every create but the first with a 409.
      const existing = hasStatus(error, 409)
        ? (await this.categories()).find(
            ({ displayName }) =>
              displayName.toLowerCase() === name.toLowerCase(),
          )
        : undefined;

      if (existing === undefined) {
        throw error;
      }

      return existing.displayName;
    }
  }
}
