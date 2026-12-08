import type {
  MailboxChanges,
  MailboxEmail,
  MailboxSource,
  ReplyTarget,
} from "../../autoDraft/types.js";
import { CursorExpiredError } from "../../autoDraft/utils.js";
import {
  OUTLOOK_DRAFT_KEY_PROPERTY,
  OUTLOOK_WATCH_FIELDS,
} from "../constants.js";
import type { GraphMessage } from "../types.js";
import { graphFilterValue, hasStatus } from "../utils.js";
import { GraphClient } from "./graphClient.js";

const toMailboxEmail = ({
  id,
  receivedDateTime,
  from,
  isDraft,
}: GraphMessage): MailboxEmail => ({
  id,
  receivedAt: new Date(receivedDateTime),
  from: from?.emailAddress.address
    ? [from.emailAddress.address.toLowerCase()]
    : [],
  isDraft: isDraft ?? false,
});

/**
 * Reads an Outlook inbox's new emails through Microsoft Graph's delta query, whose delta link is the cursor, and
 * saves reply drafts in it, each tagged with its key in an extended property so a retry finds it.
 */
export class OutlookMailboxSource implements MailboxSource {
  private readonly client: GraphClient;

  public constructor(accessToken: string, rootUrl?: string) {
    this.client = new GraphClient(accessToken, rootUrl);
  }

  public async changesSince(cursor: string): Promise<MailboxChanges> {
    try {
      return await this.readDelta(cursor);
    } catch (error) {
      if (hasStatus(error, 410)) {
        throw new CursorExpiredError(
          "Microsoft Graph no longer keeps the inbox's changes from that cursor",
        );
      }

      throw error;
    }
  }

  public async resync(since: Date): Promise<MailboxChanges> {
    return this.readDelta("/me/mailFolders/inbox/messages/delta", {
      changeType: "created",
      $filter: `receivedDateTime ge ${since.toISOString()}`,
      $select: OUTLOOK_WATCH_FIELDS.join(","),
    });
  }

  public async fetchRaw(id: string) {
    return this.client.getText(`/me/messages/${id}/$value`);
  }

  public async createDraftOnce(
    draftKey: string,
    { id }: ReplyTarget,
    writeBody: () => Promise<string>,
  ) {
    if (await this.hasDraft(draftKey)) {
      return false;
    }

    const body = await writeBody();

    if (await this.hasDraft(draftKey)) {
      return false;
    }

    const draft = await this.client.post<GraphMessage>(
      `/me/messages/${id}/createReply`,
    );

    await this.client.patch(`/me/messages/${draft.id}`, {
      body: { contentType: "text", content: body },
      singleValueExtendedProperties: [
        { id: OUTLOOK_DRAFT_KEY_PROPERTY, value: draftKey },
      ],
    });

    return true;
  }

  private async readDelta(url: string, query: Record<string, string> = {}) {
    const { items, deltaLink } = await this.client.allPages(url, query);

    const emails = items
      .filter((message) => message["@removed"] === undefined)
      .map(toMailboxEmail);

    return { emails, cursor: deltaLink ?? url };
  }

  private async hasDraft(draftKey: string) {
    const { value } = await this.client.get<{ value: GraphMessage[] }>(
      "/me/mailFolders/drafts/messages",
      {
        $filter: `singleValueExtendedProperties/any(property: property/id eq ${graphFilterValue(OUTLOOK_DRAFT_KEY_PROPERTY)} and property/value eq ${graphFilterValue(draftKey)})`,
        $select: "id",
        $top: "1",
      },
    );

    return value.length > 0;
  }
}
