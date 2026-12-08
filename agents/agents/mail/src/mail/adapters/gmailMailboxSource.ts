import type { gmail_v1 } from "@googleapis/gmail";
import addressparser from "nodemailer/lib/addressparser";
import type {
  MailboxChanges,
  MailboxEmail,
  MailboxSource,
  ReplyTarget,
} from "../../autoDraft/types.js";
import {
  composeReplyDraft,
  CursorExpiredError,
} from "../../autoDraft/utils.js";
import { GMAIL_DRAFT_LABEL_ID, GMAIL_INBOX_LABEL_ID } from "../constants.js";
import {
  createGmailClient,
  epochSeconds,
  gmailHeader,
  hasStatus,
  messageIdQuery,
} from "../utils.js";

const allPages = async <Page extends { nextPageToken?: string | null }>(
  readPage: (pageToken: string | undefined) => Promise<Page>,
) => {
  const pages: Page[] = [];
  let pageToken: string | undefined;

  do {
    const page = await readPage(pageToken);

    pages.push(page);
    pageToken = page.nextPageToken ?? undefined;
  } while (pageToken !== undefined);

  return pages;
};

const toMailboxEmail = ({
  id,
  internalDate,
  labelIds,
  payload,
}: gmail_v1.Schema$Message): MailboxEmail => ({
  id: id!,
  receivedAt: new Date(Number(internalDate)),
  from: addressparser(gmailHeader(payload, "From"), { flatten: true }).map(
    ({ address }) => address.toLowerCase(),
  ),
  isDraft: labelIds?.includes(GMAIL_DRAFT_LABEL_ID) ?? false,
});

export class GmailMailboxSource implements MailboxSource {
  private readonly client: gmail_v1.Gmail;

  public constructor(
    accessToken: string,
    private readonly emailAddress: string,
    rootUrl?: string,
  ) {
    this.client = createGmailClient(accessToken, rootUrl);
  }

  public async changesSince(cursor: string): Promise<MailboxChanges> {
    const pages = await this.historyPages(cursor);

    const ids = pages.flatMap(({ history }) =>
      (history ?? []).flatMap(({ messagesAdded }) =>
        (messagesAdded ?? []).map(({ message }) => message!.id!),
      ),
    );

    return {
      emails: await this.describe(ids),
      cursor: pages.at(-1)?.historyId ?? cursor,
    };
  }

  public async resync(since: Date): Promise<MailboxChanges> {
    // WARNING: the history id is read before listing, so an email that arrives during the listing is still
    // in the next history, even if the listing missed it.
    const { data: profile } = await this.client.users.getProfile({
      userId: "me",
    });

    const pages = await allPages(
      async (pageToken) =>
        (
          await this.client.users.messages.list({
            userId: "me",
            q: `in:inbox after:${epochSeconds(since)}`,
            ...(pageToken && { pageToken }),
          })
        ).data,
    );

    const ids = pages.flatMap(({ messages }) =>
      (messages ?? []).map(({ id }) => id!),
    );

    return { emails: await this.describe(ids), cursor: profile.historyId! };
  }

  public async fetchRaw(id: string) {
    const { data } = await this.client.users.messages.get({
      userId: "me",
      id,
      format: "raw",
    });

    return Buffer.from(data.raw!, "base64url");
  }

  /** {@inheritDoc MailboxSource.createDraftOnce} */
  public async createDraftOnce(
    draftKey: string,
    { id, email }: ReplyTarget,
    writeBody: () => Promise<string>,
  ) {
    if (await this.hasDraft(draftKey)) {
      return false;
    }

    const body = await writeBody();

    if (await this.hasDraft(draftKey)) {
      return false;
    }

    const { data: answered } = await this.client.users.messages.get({
      userId: "me",
      id,
      format: "minimal",
    });

    const raw = await composeReplyDraft({
      email,
      from: this.emailAddress,
      body,
      messageId: draftKey,
    });

    await this.client.users.drafts.create({
      userId: "me",
      requestBody: {
        message: {
          raw: raw.toString("base64url"),
          threadId: answered.threadId ?? null,
        },
      },
    });

    return true;
  }

  private async historyPages(cursor: string) {
    try {
      return await allPages(
        async (pageToken) =>
          (
            await this.client.users.history.list({
              userId: "me",
              startHistoryId: cursor,
              historyTypes: ["messageAdded"],
              labelId: GMAIL_INBOX_LABEL_ID,
              ...(pageToken && { pageToken }),
            })
          ).data,
      );
    } catch (error) {
      if (hasStatus(error, 404)) {
        throw new CursorExpiredError(
          `Gmail no longer keeps history from ${cursor}`,
        );
      }

      throw error;
    }
  }

  private async describe(ids: string[]) {
    const emails: MailboxEmail[] = [];

    for (const id of new Set(ids)) {
      const message = await this.metadata(id);

      if (message !== undefined) {
        emails.push(toMailboxEmail(message));
      }
    }

    return emails;
  }

  private async metadata(id: string) {
    try {
      const { data } = await this.client.users.messages.get({
        userId: "me",
        id,
        format: "metadata",
        metadataHeaders: ["From"],
      });

      return data;
    } catch (error) {
      // WARNING: an email can be deleted between being listed and being read.
      if (hasStatus(error, 404)) {
        return undefined;
      }

      throw error;
    }
  }

  private async hasDraft(draftKey: string) {
    const { data } = await this.client.users.drafts.list({
      userId: "me",
      q: `${messageIdQuery(draftKey)} in:drafts`,
      maxResults: 1,
    });

    return (data.drafts ?? []).length > 0;
  }
}
