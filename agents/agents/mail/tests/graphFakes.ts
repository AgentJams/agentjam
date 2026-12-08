import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import addressparser from "nodemailer/lib/addressparser";
import {
  composeEmail,
  headerOf,
  OWN_ADDRESS,
  type FakeEmail,
} from "./fakes.js";

export interface FakeGraphMessage {
  id: string;
  conversationId: string;
  parentFolderId: string;
  receivedDateTime: string;
  categories: string[];
  isRead: boolean;
  isDraft: boolean;
  internetMessageId: string;
  raw: Buffer;
  body?: string;
  /** The subject and recipients a draft was given, which its raw message doesn't hold. */
  subject?: string;
  toRecipients?: FakeGraphRecipient[];
  /** The values of the message's single-value extended properties, by property id. */
  properties: Record<string, string>;
  /** The version of the mailbox the message was created in, which delta links count from. */
  createdIn: number;
}

interface FakeGraphRecipient {
  emailAddress: { name?: string; address?: string | undefined };
}

interface FakeGraphBatchRequest {
  id: string;
  method: string;
  url: string;
  body?: FakeGraphRequestBody;
}

interface FakeGraphExtendedProperty {
  id: string;
  value: string;
}

interface FakeGraphDraft {
  subject: string;
  body: { content: string };
  toRecipients: FakeGraphRecipient[];
}

interface FakeGraphMessageChanges extends Partial<FakeGraphDraft> {
  categories?: string[];
  isRead?: boolean;
  singleValueExtendedProperties?: FakeGraphExtendedProperty[];
}

interface FakeGraphRequestBody extends FakeGraphMessageChanges {
  requests?: FakeGraphBatchRequest[];
  destinationId?: string;
  displayName?: string;
}

interface FakeGraphRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: FakeGraphRequestBody;
}

interface GraphDeliveryOptions {
  folder?: string;
  conversationId?: string;
  receivedAt?: Date;
  categories?: string[];
}

const GRAPH_PAGE_SIZE = 2;

export const FOLDER_IDS: Record<string, string> = {
  inbox: "folder-inbox",
  drafts: "folder-drafts",
  deleteditems: "folder-deleted",
  archive: "folder-archive",
  sentitems: "folder-sent",
  junkemail: "folder-junk",
};

const GRAPH_STATE_HEADERS = ["List-Unsubscribe", "List-Unsubscribe-Post"];

const kqlTerms = (search: string) =>
  search
    .replace(/^"|"$/g, "")
    .split(" ")
    .filter((term) => term !== "");

const graphError = (status: number, code: string) =>
  Response.json({ error: { code, message: code } }, { status });

const recipientsOf = (raw: Buffer, header: string) =>
  addressparser(headerOf(raw, header) ?? "").map(({ name, address }) => ({
    emailAddress: { name, address },
  }));

const textOf = ({ body, raw }: FakeGraphMessage) =>
  body ??
  raw
    .toString()
    .split(/\r?\n\r?\n/)
    .slice(1)
    .join("\n\n");

const quoted = (filter: string, field: string) =>
  new RegExp(`${field} eq '((?:[^']|'')*)'`)
    .exec(filter)?.[1]
    ?.replaceAll("''", "'");

/**
 * Serves the subset of Microsoft Graph the mail agent calls, over HTTP, for one Outlook mailbox. Messages keep
 * their ids when moved, as immutable ids do, every collection pages two items at a time unless `$top` asks for
 * another size, `$batch` runs each of its requests in turn, and delta links count the messages created so far,
 * which `expireDeltas()` forgets. A `$search` is words and the KQL properties `from:`, `to:`, `subject:`,
 * `category:`, `received>=` and `received<`, and answers newest first.
 */
export class FakeGraphServer {
  public messages: FakeGraphMessage[] = [];
  /** The messages sent from drafts, oldest first. */
  public sent: FakeGraphMessage[] = [];
  public categories: { displayName: string; color: string }[] = [];
  public requests: FakeGraphRequest[] = [];
  public rootUrl = "";
  private version = 0;
  private oldestVersion = 0;
  private nextId = 1;
  private server: Server | undefined;

  public async start() {
    this.server = createServer(
      (request, response) => void this.respond(request, response),
    );

    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");

    const { port } = this.server.address() as AddressInfo;

    this.rootUrl = `http://127.0.0.1:${port}/v1.0`;
  }

  public async stop() {
    this.server?.close();
  }

  public reset() {
    this.messages = [];
    this.sent = [];
    this.categories = [];
    this.requests = [];
    this.version = 0;
    this.oldestVersion = 0;
    this.nextId = 1;
  }

  public async deliver(
    email: FakeEmail,
    {
      folder = "inbox",
      conversationId,
      receivedAt = new Date(),
      categories = [],
    }: GraphDeliveryOptions = {},
  ) {
    const raw = await composeEmail(email);
    const id = `AAMk${this.nextId++}`;

    const message: FakeGraphMessage = {
      id,
      conversationId: conversationId ?? `conv-${id}`,
      parentFolderId: FOLDER_IDS[folder]!,
      receivedDateTime: receivedAt.toISOString(),
      categories,
      isRead: false,
      isDraft: folder === "drafts",
      internetMessageId: headerOf(raw, "Message-ID") ?? `<${id}@outlook.test>`,
      raw,
      properties: {},
      createdIn: ++this.version,
    };

    this.messages.push(message);

    return message;
  }

  public expireDeltas() {
    this.oldestVersion = this.version + 1;
  }

  public conversation(conversationId: string) {
    return this.messages.filter(
      (message) => message.conversationId === conversationId,
    );
  }

  public get drafts() {
    return this.messages.filter(
      ({ parentFolderId }) => parentFolderId === FOLDER_IDS.drafts,
    );
  }

  private async respond(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", this.rootUrl);
    const path = url.pathname.replace(/^\/v1\.0/, "");
    const chunks: Buffer[] = [];

    for await (const chunk of request) {
      chunks.push(chunk);
    }

    const body: FakeGraphRequestBody =
      chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString());

    this.requests.push({
      method: request.method!,
      path,
      query: url.searchParams,
      body,
    });

    const answer =
      path === "/$batch"
        ? await this.batch(body.requests!)
        : this.route(request.method!, path, url.searchParams, body);

    response.writeHead(answer.status, {
      "content-type": answer.headers.get("content-type") ?? "application/json",
    });

    response.end(await answer.text());
  }

  private route(
    method: string,
    path: string,
    query: URLSearchParams,
    body: FakeGraphRequestBody,
  ): Response {
    const [, , , id = "", action = ""] = path.split("/");

    const template = path
      .replace(/^\/me\/messages\/[^/]+/, "/me/messages/:id")
      .replace(
        /^\/me\/mailFolders\/(?!inbox\/messages\/delta)[^/]+/,
        "/me/mailFolders/:id",
      );

    switch (`${method} ${template}`) {
      case "GET /me":
        return Response.json({
          mail: null,
          userPrincipalName: OWN_ADDRESS,
          proxyAddresses: [`SMTP:${OWN_ADDRESS}`, "smtp:alias@example.com"],
        });

      case "GET /me/mailFolders/:id":
        return FOLDER_IDS[id] === undefined
          ? graphError(404, "ErrorItemNotFound")
          : Response.json({ id: FOLDER_IDS[id] });

      case "GET /me/mailFolders/inbox/messages/delta":
        return this.delta(query);

      case "GET /me/mailFolders/:id/messages":
        return this.page(
          this.filter(
            this.messages.filter(
              ({ parentFolderId }) => parentFolderId === FOLDER_IDS[id],
            ),
            query,
          ),
          query,
          path,
        );

      case "GET /me/messages":
        return this.page(this.filter(this.messages, query), query, path);

      case "GET /me/messages/:id":
        return this.withMessage(id, (message) =>
          Response.json(this.view(message)),
        );

      case "GET /me/messages/:id/$value":
        return this.withMessage(
          id,
          (message) =>
            new Response(message.raw.toString(), {
              headers: { "content-type": "text/plain" },
            }),
        );

      case "POST /me/messages":
        return this.createDraft(body as FakeGraphDraft);

      case "POST /me/messages/:id/createReply":
        return this.withMessage(id, (message) => this.createReply(message));

      case "POST /me/messages/:id/send":
        return this.withMessage(id, (message) => this.send(message));

      case "POST /me/messages/:id/move":
        return this.withMessage(id, (message) =>
          this.move(message, body.destinationId!),
        );

      case "PATCH /me/messages/:id":
        return this.withMessage(id, (message) => this.update(message, body));

      case "GET /me/outlook/masterCategories":
        return Response.json({ value: this.categories });

      case "POST /me/outlook/masterCategories":
        return this.createCategory(body.displayName!);

      default:
        return graphError(404, `No route for ${method} ${path} (${action})`);
    }
  }

  private async batch(requests: FakeGraphBatchRequest[]) {
    const responses = await Promise.all(
      requests.map(async ({ id, method, url, body }) => {
        const answer = this.route(
          method,
          new URL(url, this.rootUrl).pathname,
          new URL(url, this.rootUrl).searchParams,
          body ?? {},
        );

        return { id, status: answer.status, body: await answer.json() };
      }),
    );

    return Response.json({ responses });
  }

  private withMessage(
    id: string,
    answer: (message: FakeGraphMessage) => Response,
  ) {
    const message = this.messages.find((candidate) => candidate.id === id);

    return message === undefined
      ? graphError(404, "ErrorItemNotFound")
      : answer(message);
  }

  private filter(messages: FakeGraphMessage[], query: URLSearchParams) {
    const filter = query.get("$filter") ?? "";
    const search = query.get("$search");
    const conversationId = quoted(filter, "conversationId");
    const internetMessageId = quoted(filter, "internetMessageId");
    const propertyId = quoted(filter, "property/id");
    const propertyValue = quoted(filter, "property/value");

    if (search !== null) {
      return messages
        .filter((message) =>
          kqlTerms(search).every((term) => this.matches(message, term)),
        )
        .toReversed();
    }

    return messages.filter(
      (message) =>
        (conversationId === undefined ||
          message.conversationId === conversationId) &&
        (internetMessageId === undefined ||
          message.internetMessageId === internetMessageId) &&
        (propertyId === undefined ||
          message.properties[propertyId] === propertyValue),
    );
  }

  private matches(message: FakeGraphMessage, term: string) {
    const [, property, operator, value = ""] =
      /^(\w+)(:|>=|<)(.*)$/.exec(term) ?? [];

    const headerHas = (name: string) =>
      (headerOf(message.raw, name) ?? "")
        .toLowerCase()
        .includes(value.toLowerCase());

    if (property === undefined) {
      return message.raw.toString().toLowerCase().includes(term.toLowerCase());
    }

    switch (`${property.toLowerCase()}${operator}`) {
      case "from:":
        return headerHas("From");

      case "to:":
        return headerHas("To");

      case "subject:":
        return headerHas("Subject");

      case "category:":
        return message.categories.some(
          (category) => category.toLowerCase() === value.toLowerCase(),
        );

      case "received>=":
        return message.receivedDateTime >= value;

      case "received<":
        return message.receivedDateTime < value;

      default:
        throw new Error(`The fake Graph server can't search for ${term}`);
    }
  }

  private page(
    messages: FakeGraphMessage[],
    query: URLSearchParams,
    path: string,
  ) {
    const start = Number(query.get("$skiptoken") ?? 0);
    const end = start + Number(query.get("$top") ?? GRAPH_PAGE_SIZE);
    const next = new URL(`${this.rootUrl}${path}`);

    for (const [name, value] of query) next.searchParams.set(name, value);
    next.searchParams.set("$skiptoken", String(end));

    return Response.json({
      value: messages.slice(start, end).map((message) => this.view(message)),
      ...(end < messages.length && { "@odata.nextLink": next.toString() }),
    });
  }

  private delta(query: URLSearchParams) {
    const token = query.get("$deltatoken");
    const skip = Number(query.get("$skiptoken") ?? 0);

    if (query.get("changeType") !== "created") {
      throw new Error(
        "The fake Graph server only serves created-message deltas",
      );
    }

    if (token !== null && Number(token) < this.oldestVersion) {
      return graphError(410, "SyncStateNotFound");
    }

    const since = query.get("$filter")?.match(/receivedDateTime ge (\S+)/)?.[1];

    const created = this.messages.filter(
      (message) =>
        message.parentFolderId === FOLDER_IDS.inbox &&
        (token === null
          ? since === undefined || message.receivedDateTime >= since
          : message.createdIn > Number(token)),
    );

    const items = created.slice(skip, skip + GRAPH_PAGE_SIZE);
    const link = new URL(`${this.rootUrl}/me/mailFolders/inbox/messages/delta`);
    const isLast = skip + GRAPH_PAGE_SIZE >= created.length;

    link.searchParams.set("changeType", "created");

    if (isLast) {
      link.searchParams.set("$deltatoken", String(this.version));
    } else {
      for (const [name, value] of query) link.searchParams.set(name, value);
      link.searchParams.set("$skiptoken", String(skip + GRAPH_PAGE_SIZE));
    }

    return Response.json({
      value: items.map((message) => this.view(message)),
      [isLast ? "@odata.deltaLink" : "@odata.nextLink"]: link.toString(),
    });
  }

  private createReply(answered: FakeGraphMessage) {
    return this.addDraft({
      ...answered,
      subject: `RE: ${headerOf(answered.raw, "Subject") ?? ""}`,
      toRecipients: recipientsOf(answered.raw, "From"),
    });
  }

  private createDraft({ subject, body, toRecipients }: FakeGraphDraft) {
    return this.addDraft({
      conversationId: `conv-draft-${this.nextId}`,
      raw: Buffer.from(`From: ${OWN_ADDRESS}\r\n\r\n`),
      body: body.content,
      subject,
      toRecipients,
    });
  }

  private addDraft(
    fields: Pick<FakeGraphMessage, "conversationId" | "raw"> &
      Partial<FakeGraphMessage>,
  ) {
    const draft: FakeGraphMessage = {
      ...fields,
      id: `AAMk${this.nextId++}`,
      parentFolderId: FOLDER_IDS.drafts!,
      isDraft: true,
      isRead: true,
      categories: [],
      internetMessageId: `<draft-${this.nextId}@outlook.test>`,
      receivedDateTime: new Date().toISOString(),
      properties: {},
      createdIn: ++this.version,
    };

    this.messages.push(draft);

    return Response.json(this.view(draft), { status: 201 });
  }

  private send(message: FakeGraphMessage) {
    if (!message.isDraft) {
      return graphError(400, "ErrorInvalidRequest");
    }

    Object.assign(message, {
      parentFolderId: FOLDER_IDS.sentitems,
      isDraft: false,
    });

    this.sent.push(message);

    return new Response(null, { status: 202 });
  }

  private move(message: FakeGraphMessage, destinationId: string) {
    message.parentFolderId = FOLDER_IDS[destinationId] ?? destinationId;

    return Response.json(this.view(message), { status: 201 });
  }

  private update(message: FakeGraphMessage, changes: FakeGraphMessageChanges) {
    const properties = Object.fromEntries(
      (changes.singleValueExtendedProperties ?? []).map(({ id, value }) => [
        id,
        value,
      ]),
    );

    Object.assign(message, {
      ...(changes.categories && { categories: changes.categories }),
      ...(changes.isRead !== undefined && { isRead: changes.isRead }),
      ...(changes.body && { body: changes.body.content }),
      ...(changes.subject !== undefined && { subject: changes.subject }),
      ...(changes.toRecipients && { toRecipients: changes.toRecipients }),
      properties: { ...message.properties, ...properties },
    });

    return Response.json(this.view(message));
  }

  private createCategory(displayName: string) {
    if (
      this.categories.some(
        (category) =>
          category.displayName.toLowerCase() === displayName.toLowerCase(),
      )
    ) {
      return graphError(409, "ErrorDuplicateCategory");
    }

    const category = { displayName, color: "preset0" };

    this.categories.push(category);

    return Response.json(category, { status: 201 });
  }

  private view(message: FakeGraphMessage) {
    const { raw } = message;

    return {
      id: message.id,
      conversationId: message.conversationId,
      parentFolderId: message.parentFolderId,
      receivedDateTime: message.receivedDateTime,
      categories: message.categories,
      isRead: message.isRead,
      isDraft: message.isDraft,
      internetMessageId: message.internetMessageId,
      subject: message.subject ?? headerOf(raw, "Subject") ?? "",
      from: recipientsOf(raw, "From")[0] ?? null,
      replyTo: recipientsOf(raw, "Reply-To"),
      toRecipients: message.toRecipients ?? recipientsOf(raw, "To"),
      ccRecipients: recipientsOf(raw, "Cc"),
      bccRecipients: recipientsOf(raw, "Bcc"),
      bodyPreview: textOf(message).slice(0, 255),
      body: { contentType: "text", content: textOf(message) },
      internetMessageHeaders: GRAPH_STATE_HEADERS.flatMap((name) => {
        const value = headerOf(raw, name);

        return value === undefined ? [] : [{ name, value }];
      }),
    };
  }
}

export const graphServer = new FakeGraphServer();
