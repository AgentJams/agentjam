import { mapWithConcurrency } from "@agentjam/lib-utils";
import { AgentDeclinedError } from "@agentjam/sdk";
import type { gmail_v1 } from "@googleapis/gmail";
import {
  GMAIL_ARCHIVE_FOLDER,
  GMAIL_BATCH_MODIFY_SIZE,
  GMAIL_DRAFT_HEADERS,
  GMAIL_DRAFT_LABEL_ID,
  GMAIL_DRAFTS_PAGE_SIZE,
  GMAIL_FOLDER_LABEL_IDS,
  GMAIL_INBOX_LABEL_ID,
  GMAIL_READ_CONCURRENCY,
  GMAIL_REPLY_HEADERS,
  GMAIL_SEARCH_PAGE_SIZE,
  GMAIL_STATE_HEADERS,
  GMAIL_SUMMARY_HEADERS,
  GMAIL_TRASH_LABEL_ID,
  GMAIL_UNREAD_LABEL_ID,
  MAX_BODY_CHARACTERS,
} from "../constants.js";
import type {
  AnsweredEmail,
  GmailLabelChange,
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
  MailThreading,
  SavedDraft,
} from "../types.js";
import {
  addressedReply,
  chunksOf,
  composeDraft,
  createGmailClient,
  epochSeconds,
  gmailHeader,
  hasStatus,
  isMessageId,
  mailboxAddresses,
  messageIdQuery,
} from "../utils.js";

const plainTextBody = (
  part: gmail_v1.Schema$MessagePart,
): string | undefined => {
  if (part.mimeType === "text/plain" && part.body?.data) {
    return Buffer.from(part.body.data, "base64url").toString("utf8");
  }

  return part.parts?.map(plainTextBody).find((body) => body !== undefined);
};

const toAnswered = ({
  id,
  payload,
}: gmail_v1.Schema$Message): AnsweredEmail => ({
  id: id!,
  subject: gmailHeader(payload, "Subject"),
  from: gmailHeader(payload, "From"),
  replyTo: gmailHeader(payload, "Reply-To"),
  to: gmailHeader(payload, "To"),
});

const threadingOf = ({
  payload,
}: gmail_v1.Schema$Message): MailThreading | undefined => {
  const messageId = gmailHeader(payload, "Message-ID");
  const references = gmailHeader(payload, "References").split(/\s+/);

  return messageId === ""
    ? undefined
    : {
        inReplyTo: messageId,
        references: [...references.filter(Boolean), messageId],
      };
};

const toGmailQuery = ({
  text,
  from,
  to,
  participant,
  subject,
  after,
  before,
}: MailSearchCriteria) =>
  [
    text,
    from && `from:${from}`,
    to && `to:${to}`,
    participant && `{from:${participant} to:${participant} cc:${participant}}`,
    subject && `subject:(${subject})`,
    after && `after:${epochSeconds(after)}`,
    before && `before:${epochSeconds(before)}`,
  ]
    .filter(Boolean)
    .join(" ");

export class GmailAdapter implements MailAdapter {
  private readonly client: gmail_v1.Gmail;

  public constructor(accessToken: string, rootUrl?: string) {
    this.client = createGmailClient(accessToken, rootUrl);
  }

  public async getAccountAddresses(): Promise<MailAccountAddresses> {
    const [{ data: profile }, { data: sendAs }] = await Promise.all([
      this.client.users.getProfile({ userId: "me" }),
      this.client.users.settings.sendAs.list({ userId: "me" }),
    ]);

    const primary = profile.emailAddress!.toLowerCase();

    const aliases = (sendAs.sendAs ?? []).map(({ sendAsEmail }) =>
      sendAsEmail!.toLowerCase(),
    );

    return { primary, all: [...new Set([primary, ...aliases])] };
  }

  public async searchMessages(criteria: MailSearchCriteria) {
    const labels = await this.labels();

    const labelId =
      criteria.label === undefined
        ? undefined
        : this.labelId(labels, criteria.label);

    const { data } = await this.client.users.messages.list({
      userId: "me",
      q: toGmailQuery(criteria),
      maxResults: criteria.limit,
      ...(labelId && { labelIds: [labelId] }),
    });

    return Promise.all(
      (data.messages ?? []).map(async ({ id }) => {
        const { data: message } = await this.client.users.messages.get({
          userId: "me",
          id: id!,
          format: "metadata",
          metadataHeaders: GMAIL_SUMMARY_HEADERS,
        });

        return this.toSummary(message, labels);
      }),
    );
  }

  public async getThread(threadId: string): Promise<MailThread> {
    const labels = await this.labels();

    const { data } = await this.client.users.threads.get({
      userId: "me",
      id: threadId,
      format: "full",
    });

    return {
      id: threadId,
      messages: (data.messages ?? []).map((message) =>
        this.toMessage(message, labels),
      ),
    };
  }

  public async listLabels() {
    const labels = await this.userLabels();

    return labels.map(({ name }) => name!);
  }

  public async trashThread(threadId: string) {
    await this.client.users.threads.trash({ userId: "me", id: threadId });
  }

  public async archiveThread(threadId: string) {
    await this.modifyThread(threadId, {
      removeLabelIds: [GMAIL_INBOX_LABEL_ID],
    });
  }

  public async markThreadRead(threadId: string, read: boolean) {
    await this.modifyThread(
      threadId,
      read
        ? { removeLabelIds: [GMAIL_UNREAD_LABEL_ID] }
        : { addLabelIds: [GMAIL_UNREAD_LABEL_ID] },
    );
  }

  public async addLabels(threadId: string, labelNames: string[]) {
    await this.modifyThread(threadId, {
      addLabelIds: await this.labelIdsCreating(labelNames),
    });
  }

  public async labelMessage(messageId: string, labelNames: string[]) {
    const { data } = await this.client.users.messages.list({
      userId: "me",
      q: messageIdQuery(messageId),
    });

    const ids = (data.messages ?? []).map(({ id }) => id!);

    if (ids.length === 0) {
      return false;
    }

    await this.client.users.messages.batchModify({
      userId: "me",
      requestBody: {
        ids,
        addLabelIds: await this.labelIdsCreating(labelNames),
      },
    });

    return true;
  }

  public async removeLabels(threadId: string, labelNames: string[]) {
    const labels = await this.userLabels();

    await this.modifyThread(threadId, {
      removeLabelIds: labelNames.map((name) => this.labelId(labels, name)),
    });
  }

  public async createDraft(draft: MailDraft) {
    const { primary, all } = await this.getAccountAddresses();

    const answered =
      draft.threadId === undefined
        ? undefined
        : await this.answeredMessage(draft.threadId);

    const raw = await composeDraft({
      ...draft,
      ...(answered && addressedReply(draft, toAnswered(answered), all)),
      from: primary,
      threading: answered && threadingOf(answered),
    });

    const { data } = await this.client.users.drafts.create({
      userId: "me",
      requestBody: {
        message: {
          raw: raw.toString("base64url"),
          ...(answered && { threadId: answered.threadId! }),
        },
      },
    });

    return data.id!;
  }

  public async readDraft(draftId: string): Promise<SavedDraft> {
    const draft = await this.findDraft(draftId);

    const message =
      draft === undefined
        ? undefined
        : await this.metadata(draft.message!.id!, GMAIL_DRAFT_HEADERS);

    if (draft === undefined || message === undefined) {
      throw new AgentDeclinedError(
        `The mailbox has no draft with the id ${draftId}`,
      );
    }

    return {
      id: draft.id!,
      threadId: message.threadId!,
      subject: gmailHeader(message.payload, "Subject"),
      recipients: ["To", "Cc", "Bcc"].flatMap((name) =>
        mailboxAddresses(gmailHeader(message.payload, name)),
      ),
    };
  }

  public async sendDraft(draftId: string) {
    await this.client.users.drafts.send({
      userId: "me",
      requestBody: { id: draftId },
    });
  }

  public async searchPage(
    { query }: MailSearch,
    pageToken?: string,
  ): Promise<MailMatchPage> {
    const { data } = await this.client.users.messages.list({
      userId: "me",
      q: query,
      maxResults: GMAIL_SEARCH_PAGE_SIZE,
      ...(pageToken !== undefined && { pageToken }),
    });

    return {
      matches: (data.messages ?? []).map(({ id, threadId }) => ({
        id: id!,
        threadId: threadId!,
      })),
      nextPageToken: data.nextPageToken ?? undefined,
    };
  }

  public async describeMessages(messageIds: string[]) {
    const labels = await this.labels();

    const messages = await mapWithConcurrency(
      messageIds,
      GMAIL_READ_CONCURRENCY,
      (id) => this.metadata(id),
    );

    return messages.flatMap((message) =>
      message === undefined ? [] : [this.toState(message, labels)],
    );
  }

  public async readMessages(messageIds: string[]) {
    const labels = await this.labels();

    const messages = await mapWithConcurrency(
      messageIds,
      GMAIL_READ_CONCURRENCY,
      (id) => this.full(id),
    );

    return messages.flatMap((message) =>
      message === undefined ? [] : [this.toMessage(message, labels)],
    );
  }

  public async describeThread(threadId: string) {
    const [labels, messages] = await Promise.all([
      this.labels(),
      this.threadMetadata(threadId, GMAIL_SUMMARY_HEADERS),
    ]);

    return messages.map((message) => this.toSummary(message, labels));
  }

  public async changeMessages(
    messages: MailMessageState[],
    change: MailChange,
  ) {
    await this.modifyMessages(
      messages.map(({ id }) => id),
      await this.labelChange(change),
    );
  }

  public async restoreMessages(reversals: MailReversal[]) {
    // INVARIANT: only messages the mailbox still has are restored, since one batch names many messages and
    // a message deleted since the change must not fail the rest.
    const remaining = await this.describeMessages(
      reversals.map(({ messageId }) => messageId),
    );

    const remainingIds = new Set(remaining.map(({ id }) => id));

    await this.labelIdsCreating([
      ...new Set(reversals.flatMap(({ addLabels = [] }) => addLabels)),
    ]);

    const labels = await this.userLabels();

    const changes = reversals
      .filter(({ messageId }) => remainingIds.has(messageId))
      .map((reversal) => ({
        id: reversal.messageId,
        change: this.reversalChange(reversal, labels),
      }));

    const groups = Map.groupBy(changes, ({ change }) => JSON.stringify(change));

    for (const group of groups.values()) {
      await this.modifyMessages(
        group.map(({ id }) => id),
        group[0]!.change,
      );
    }
  }

  private async modifyMessages(
    ids: string[],
    { addLabelIds = [], removeLabelIds = [] }: GmailLabelChange,
  ) {
    if (addLabelIds.length === 0 && removeLabelIds.length === 0) {
      return;
    }

    for (const chunk of chunksOf(ids, GMAIL_BATCH_MODIFY_SIZE)) {
      await this.client.users.messages.batchModify({
        userId: "me",
        requestBody: { ids: chunk, addLabelIds, removeLabelIds },
      });
    }
  }

  private async labelChange(change: MailChange): Promise<GmailLabelChange> {
    switch (change.action) {
      case "trash":
        return { addLabelIds: [GMAIL_TRASH_LABEL_ID] };

      case "archive":
        return { removeLabelIds: [GMAIL_INBOX_LABEL_ID] };

      case "markRead":
        return change.read
          ? { removeLabelIds: [GMAIL_UNREAD_LABEL_ID] }
          : { addLabelIds: [GMAIL_UNREAD_LABEL_ID] };

      case "addLabels":
        return { addLabelIds: await this.labelIdsCreating(change.labels) };

      case "removeLabels": {
        const labels = await this.userLabels();

        return {
          removeLabelIds: change.labels.map((name) =>
            this.labelId(labels, name),
          ),
        };
      }

      default: {
        const unknown: never = change;

        throw new Error(`Unknown change: ${JSON.stringify(unknown)}`);
      }
    }
  }

  private reversalChange(
    { folder, read, addLabels = [], removeLabels = [] }: MailReversal,
    labels: gmail_v1.Schema$Label[],
  ): GmailLabelChange {
    const folderLabelIds =
      folder === undefined || folder === GMAIL_ARCHIVE_FOLDER ? [] : [folder];

    return {
      addLabelIds: [
        ...folderLabelIds,
        ...(read === false ? [GMAIL_UNREAD_LABEL_ID] : []),
        ...addLabels.map((name) => this.labelId(labels, name)),
      ],
      removeLabelIds: [
        ...(folder === undefined || folder === GMAIL_TRASH_LABEL_ID
          ? []
          : [GMAIL_TRASH_LABEL_ID]),
        ...(read === true ? [GMAIL_UNREAD_LABEL_ID] : []),
        ...removeLabels.flatMap((name) => this.findLabelId(labels, name) ?? []),
      ],
    };
  }

  private async metadata(id: string, metadataHeaders = GMAIL_STATE_HEADERS) {
    try {
      const { data } = await this.client.users.messages.get({
        userId: "me",
        id,
        format: "metadata",
        metadataHeaders,
      });

      return data;
    } catch (error) {
      // WARNING: a message can be deleted between being listed and being read.
      if (hasStatus(error, 404)) {
        return undefined;
      }

      throw error;
    }
  }

  private async answeredMessage(threadId: string) {
    const messages = isMessageId(threadId)
      ? await this.messagesWithId(threadId)
      : await this.threadMetadata(threadId, GMAIL_REPLY_HEADERS);

    const answered = messages.findLast(
      ({ labelIds }) => !labelIds?.includes(GMAIL_DRAFT_LABEL_ID),
    );

    if (answered === undefined) {
      throw new AgentDeclinedError(
        `The mailbox has no email to reply to in a thread with the id ${threadId}`,
      );
    }

    return answered;
  }

  private async findDraft(id: string) {
    let pageToken: string | undefined;

    do {
      const { data } = await this.client.users.drafts.list({
        userId: "me",
        maxResults: GMAIL_DRAFTS_PAGE_SIZE,
        ...(pageToken !== undefined && { pageToken }),
      });

      const draft = data.drafts?.find(
        (candidate) => candidate.id === id || candidate.message?.id === id,
      );

      if (draft !== undefined) {
        return draft;
      }

      pageToken = data.nextPageToken ?? undefined;
    } while (pageToken !== undefined);

    return undefined;
  }

  private async messagesWithId(messageId: string) {
    const { data } = await this.client.users.messages.list({
      userId: "me",
      q: messageIdQuery(messageId),
    });

    const messages = await mapWithConcurrency(
      data.messages ?? [],
      GMAIL_READ_CONCURRENCY,
      ({ id }) => this.metadata(id!, GMAIL_REPLY_HEADERS),
    );

    return messages.filter((message) => message !== undefined);
  }

  private async full(id: string) {
    try {
      const { data } = await this.client.users.messages.get({
        userId: "me",
        id,
        format: "full",
      });

      return data;
    } catch (error) {
      // WARNING: a message can be deleted between being listed and being read.
      if (hasStatus(error, 404)) {
        return undefined;
      }

      throw error;
    }
  }

  private async threadMetadata(threadId: string, metadataHeaders: string[]) {
    try {
      const { data } = await this.client.users.threads.get({
        userId: "me",
        id: threadId,
        format: "metadata",
        metadataHeaders,
      });

      return data.messages ?? [];
    } catch (error) {
      if (hasStatus(error, 404)) {
        return [];
      }

      throw error;
    }
  }

  private async modifyThread(
    threadId: string,
    requestBody: gmail_v1.Schema$ModifyThreadRequest,
  ) {
    await this.client.users.threads.modify({
      userId: "me",
      id: threadId,
      requestBody,
    });
  }

  private async labels() {
    const { data } = await this.client.users.labels.list({ userId: "me" });

    return data.labels ?? [];
  }

  private async userLabels() {
    const labels = await this.labels();

    return labels.filter(({ type }) => type === "user");
  }

  private async labelIdsCreating(labelNames: string[]) {
    const labels = await this.userLabels();

    return Promise.all(
      labelNames.map(
        async (name) =>
          this.findLabelId(labels, name) ?? (await this.createLabel(name)),
      ),
    );
  }

  private async createLabel(name: string) {
    try {
      const { data } = await this.client.users.labels.create({
        userId: "me",
        requestBody: { name },
      });

      return data.id!;
    } catch (error) {
      // WARNING: runs for emails that arrive together can create the same new label at once, and Gmail
      // rejects every create but the first with a 409.
      const existingId = hasStatus(error, 409)
        ? this.findLabelId(await this.userLabels(), name)
        : undefined;

      if (existingId === undefined) {
        throw error;
      }

      return existingId;
    }
  }

  private findLabelId(labels: gmail_v1.Schema$Label[], name: string) {
    return (
      labels.find((label) => label.name?.toLowerCase() === name.toLowerCase())
        ?.id ?? undefined
    );
  }

  private labelId(labels: gmail_v1.Schema$Label[], name: string) {
    const id = this.findLabelId(labels, name);

    if (id === undefined) {
      throw new Error(`No label named "${name}" exists in the mailbox`);
    }

    return id;
  }

  private toSummary(
    message: gmail_v1.Schema$Message,
    labels: gmail_v1.Schema$Label[],
  ): MailMessageSummary {
    const labelNamesById = new Map(labels.map(({ id, name }) => [id, name]));

    return {
      id: message.id!,
      threadId: message.threadId!,
      from: gmailHeader(message.payload, "From"),
      to: gmailHeader(message.payload, "To"),
      subject: gmailHeader(message.payload, "Subject"),
      date: new Date(Number(message.internalDate)).toISOString(),
      labels: (message.labelIds ?? []).map(
        (id) => labelNamesById.get(id) ?? id,
      ),
      snippet: message.snippet ?? "",
      draft: (message.labelIds ?? []).includes(GMAIL_DRAFT_LABEL_ID),
    };
  }

  private toState(
    message: gmail_v1.Schema$Message,
    labels: gmail_v1.Schema$Label[],
  ): MailMessageState {
    const labelIds = message.labelIds ?? [];

    const folder =
      GMAIL_FOLDER_LABEL_IDS.find((id) => labelIds.includes(id)) ??
      GMAIL_ARCHIVE_FOLDER;

    return {
      ...this.toSummary(message, labels),
      folder,
      inInbox: folder === GMAIL_INBOX_LABEL_ID,
      inTrash: folder === GMAIL_TRASH_LABEL_ID,
      read: !labelIds.includes(GMAIL_UNREAD_LABEL_ID),
      ownerLabels: labels
        .filter(({ id, type }) => type === "user" && labelIds.includes(id!))
        .map(({ name }) => name!),
      unsubscribe: gmailHeader(message.payload, "List-Unsubscribe"),
      unsubscribePost: gmailHeader(message.payload, "List-Unsubscribe-Post"),
    };
  }

  private toMessage(
    message: gmail_v1.Schema$Message,
    labels: gmail_v1.Schema$Label[],
  ): MailMessage {
    const body =
      (message.payload && plainTextBody(message.payload)) ??
      message.snippet ??
      "";

    return {
      ...this.toSummary(message, labels),
      cc: gmailHeader(message.payload, "Cc"),
      body: body.slice(0, MAX_BODY_CHARACTERS),
    };
  }
}
