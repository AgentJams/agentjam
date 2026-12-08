import {
  AccessRequiredError,
  ConnectionRevokedError,
  type ConnectionHolder,
} from "@agentjam/sdk";
import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import addressparser from "nodemailer/lib/addressparser";
import MailComposer from "nodemailer/lib/mail-composer";
import type {
  MailboxChanges,
  MailboxEmail,
  MailboxSource,
  ReplyTarget,
} from "../src/autoDraft/types.js";
import {
  composeReplyDraft,
  CursorExpiredError,
} from "../src/autoDraft/utils.js";

export const OWN_ADDRESS = "me@example.com";

export interface FakeEmail {
  from: string;
  to?: string;
  cc?: string;
  subject: string;
  text: string;
  messageId?: string;
  /** Any other headers the email carries, such as `List-Unsubscribe`. */
  headers?: Record<string, string>;
}

interface FakeMailboxEmail extends MailboxEmail {
  raw: Buffer | string;
}

interface FakeDelivery {
  isDraft?: boolean;
  receivedAt?: Date;
}

const headerLines = (source: Buffer) =>
  source
    .toString()
    .split(/\r?\n\r?\n/)[0]!
    .replace(/\r?\n[ \t]+/g, " ");

export const headerOf = (source: Buffer, name: string) =>
  new RegExp(`^${name}: *(.*)$`, "im").exec(headerLines(source))?.[1]?.trim();

export const headerNamesOf = (source: Buffer) =>
  headerLines(source)
    .split(/\r?\n/)
    .map((line) => line.slice(0, line.indexOf(":")));

export const composeEmail = ({
  from,
  to = OWN_ADDRESS,
  cc,
  subject,
  text,
  messageId,
  headers,
}: FakeEmail) =>
  new MailComposer({ from, to, cc, subject, text, messageId, headers })
    .compile()
    .build();

export const bodyOf = (source: Buffer) =>
  source
    .toString()
    .split(/\r?\n\r?\n/)
    .slice(1)
    .join("\n\n")
    .trim();

const toListed = ({ raw: _raw, ...email }: FakeMailboxEmail): MailboxEmail =>
  email;

/**
 * A mailbox source holding one inbox and its drafts in memory. Its cursors count the emails seen so far, and
 * `expireCursors()` makes it forget every cursor it gave out, like a provider dropping old history.
 */
export class FakeMailboxSource implements MailboxSource {
  public emails: FakeMailboxEmail[] = [];
  public drafts = new Map<string, Buffer>();
  private generation = 0;

  public reset() {
    this.emails = [];
    this.drafts = new Map();
    this.generation = 0;
  }

  public get cursor() {
    return `${this.generation}:${this.emails.length}`;
  }

  public async deliver(email: FakeEmail, delivery: FakeDelivery = {}) {
    return this.deliverRaw(await composeEmail(email), email.from, delivery);
  }

  public deliverRaw(
    raw: Buffer | string,
    from: string,
    { isDraft = false, receivedAt = new Date() }: FakeDelivery = {},
  ) {
    const email: FakeMailboxEmail = {
      id: `m${this.emails.length + 1}`,
      receivedAt,
      from: addressparser(from, { flatten: true }).map(
        ({ address }) => address,
      ),
      isDraft,
      raw,
    };

    this.emails.push(email);

    return email;
  }

  public expireCursors() {
    this.generation += 1;
  }

  public async changesSince(cursor: string): Promise<MailboxChanges> {
    const [generation, seen] = cursor.split(":").map(Number);

    if (generation !== this.generation) {
      throw new CursorExpiredError(`The fake mailbox forgot cursor ${cursor}`);
    }

    return {
      emails: this.emails.slice(seen).map(toListed),
      cursor: this.cursor,
    };
  }

  public async resync(since: Date): Promise<MailboxChanges> {
    return {
      emails: this.emails
        .filter(({ receivedAt }) => receivedAt >= since)
        .map(toListed),
      cursor: this.cursor,
    };
  }

  public async fetchRaw(id: string) {
    const email = this.emails.find((candidate) => candidate.id === id);

    if (email === undefined) {
      throw new Error(`The fake mailbox has no email ${id}`);
    }

    return email.raw;
  }

  public async createDraftOnce(
    draftKey: string,
    { email }: ReplyTarget,
    writeBody: () => Promise<string>,
  ) {
    if (this.drafts.has(draftKey)) {
      return false;
    }

    const body = await writeBody();

    this.drafts.set(
      draftKey,
      await composeReplyDraft({
        email,
        from: OWN_ADDRESS,
        body,
        messageId: draftKey,
      }),
    );

    return true;
  }
}

export const mailbox = new FakeMailboxSource();

export interface FakeGmailMessage {
  id: string;
  threadId: string;
  labelIds: string[];
  internalDate: number;
  raw: Buffer;
}

interface FakeGmailLabel {
  id: string;
  name: string;
  type: "system" | "user";
}

interface FakeHistoryRecord {
  id: number;
  message: FakeGmailMessage;
}

interface FakeGmailRequest {
  method: string;
  path: string;
  query: URLSearchParams;
}

interface FakeGmailDraftMessage {
  raw: string;
  threadId?: string;
}

interface FakeGmailLabelChanges {
  addLabelIds?: string[];
  removeLabelIds?: string[];
}

interface FakeGmailRequestBody extends FakeGmailLabelChanges {
  id?: string;
  ids?: string[];
  name?: string;
  message?: FakeGmailDraftMessage;
}

interface DeliveryOptions {
  labelIds?: string[];
  threadId?: string;
  receivedAt?: Date;
}

const GMAIL_PAGE_SIZE = 2;

const GMAIL_HIDDEN_LABEL_IDS = ["TRASH", "SPAM"];

const GMAIL_DEFAULT_HEADERS = ["From", "To", "Subject", "Date"];

const gmailTimestamp = (value: string) =>
  /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value);

const SYSTEM_LABELS: FakeGmailLabel[] = [
  "INBOX",
  "UNREAD",
  "STARRED",
  "DRAFT",
  "SENT",
  "SPAM",
  "TRASH",
].map((id) => ({ id, name: id, type: "system" }));

const gmailError = (status: number, message: string) =>
  Response.json({ error: { code: status, message } }, { status });

const page = <Item>(items: Item[], pageToken: string | null) => {
  const start = Number(pageToken ?? 0);
  const end = start + GMAIL_PAGE_SIZE;

  return {
    items: items.slice(start, end),
    nextPageToken: end < items.length ? String(end) : undefined,
  };
};

/**
 * Serves the subset of the Gmail API the mail agent calls, over HTTP, for one mailbox. It keeps a history of
 * added messages that can be expired, and pages every list two items at a time. A search is words and the
 * operators `in:`, `is:`, `from:`, `to:`, `subject:`, `label:`, `after:`, `before:` and `rfc822msgid:`, each
 * negated by a leading `-`, and like Gmail it leaves out the trash and spam unless the search names them.
 */
export class FakeGmailServer {
  public messages: FakeGmailMessage[] = [];
  public labels: FakeGmailLabel[] = [];
  public drafts: { id: string; message: FakeGmailMessage }[] = [];
  /** The messages sent from drafts, oldest first. */
  public sent: FakeGmailMessage[] = [];
  public requests: FakeGmailRequest[] = [];
  public rootUrl = "";
  private history: FakeHistoryRecord[] = [];
  private historyId = 100;
  private oldestHistoryId = 0;
  private nextId = 1;
  private server: Server | undefined;

  public constructor() {
    this.reset();
  }

  public async start() {
    this.server = createServer(
      (request, response) => void this.respond(request, response),
    );

    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");

    const { port } = this.server.address() as AddressInfo;

    this.rootUrl = `http://127.0.0.1:${port}/`;
  }

  public async stop() {
    this.server?.close();
  }

  public reset() {
    this.messages = [];
    this.labels = [...SYSTEM_LABELS];
    this.drafts = [];
    this.sent = [];
    this.requests = [];
    this.history = [];
    this.historyId = 100;
    this.oldestHistoryId = 0;
    this.nextId = 1;
  }

  public get currentHistoryId() {
    return String(this.historyId);
  }

  public async deliver(
    email: FakeEmail,
    {
      labelIds = ["INBOX", "UNREAD"],
      threadId,
      receivedAt,
    }: DeliveryOptions = {},
  ) {
    return this.add(await composeEmail(email), labelIds, threadId, receivedAt);
  }

  public expireHistory() {
    this.oldestHistoryId = this.historyId + 1;
  }

  public thread(threadId: string) {
    return this.messages.filter((message) => message.threadId === threadId);
  }

  private add(
    raw: Buffer,
    labelIds: string[],
    threadId?: string,
    receivedAt = new Date(),
  ) {
    const id = `m${this.nextId++}`;

    const message: FakeGmailMessage = {
      id,
      threadId: threadId ?? `t${id}`,
      labelIds,
      internalDate: receivedAt.getTime(),
      raw,
    };

    this.messages.push(message);
    this.historyId += 1;
    this.history.push({ id: this.historyId, message });

    return message;
  }

  private async respond(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", this.rootUrl);
    const path = url.pathname.replace(/^\/gmail\/v1\/users\/me/, "");
    const chunks: Buffer[] = [];

    for await (const chunk of request) {
      chunks.push(chunk);
    }

    const body: FakeGmailRequestBody =
      chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString());

    this.requests.push({
      method: request.method!,
      path,
      query: url.searchParams,
    });

    const answer = this.route(request.method!, path, url.searchParams, body);

    response.writeHead(answer.status, { "content-type": "application/json" });
    response.end(await answer.text());
  }

  private route(
    method: string,
    path: string,
    query: URLSearchParams,
    body: FakeGmailRequestBody,
  ): Response {
    const id = path.split("/")[2] ?? "";

    const template = ["/messages/batchModify", "/drafts/send"].includes(path)
      ? path
      : path.replace(/^(\/\w+\/)[^/]+/, "$1:id");

    switch (`${method} ${template}`) {
      case "GET /profile":
        return Response.json({
          emailAddress: OWN_ADDRESS,
          historyId: this.currentHistoryId,
        });

      case "GET /settings/:id":
        return Response.json({ sendAs: [{ sendAsEmail: OWN_ADDRESS }] });

      case "GET /history":
        return this.listHistory(query);

      case "GET /messages":
        return this.listMessages(this.search(query.get("q") ?? ""), query);

      case "GET /messages/:id":
        return this.getMessage(id, query);

      case "POST /messages/batchModify":
        return this.modify(
          this.messages.filter((message) => body.ids!.includes(message.id)),
          body,
        );

      case "GET /drafts":
        return this.listDrafts(query);

      case "POST /drafts":
        return this.createDraft(body.message!);

      case "POST /drafts/send":
        return this.sendDraft(body.id!);

      case "GET /labels":
        return Response.json({ labels: this.labels });

      case "POST /labels":
        return this.createLabel(body.name!);

      case "GET /threads/:id":
        return this.getThread(id, query);

      case "POST /threads/:id/modify":
        return this.modify(this.thread(id), body);

      default:
        return gmailError(404, `No route for ${method} ${path}`);
    }
  }

  private listHistory(query: URLSearchParams) {
    const startHistoryId = Number(query.get("startHistoryId"));

    if (startHistoryId < this.oldestHistoryId) {
      return gmailError(404, "Requested entity was not found.");
    }

    const labelId = query.get("labelId");

    const records = this.history.filter(
      ({ id, message }) =>
        id > startHistoryId &&
        (labelId === null || message.labelIds.includes(labelId)),
    );

    const { items, nextPageToken } = page(records, query.get("pageToken"));

    return Response.json({
      history: items.map(({ id, message }) => ({
        id: String(id),
        messagesAdded: [{ message: this.minimal(message) }],
      })),
      historyId: this.currentHistoryId,
      nextPageToken,
    });
  }

  private search(q: string) {
    const terms = q.split(" ").filter((term) => term !== "");

    const searchesHidden = terms.some((term) =>
      ["in:anywhere", "in:trash", "in:spam"].includes(term),
    );

    return this.messages.filter(
      (message) =>
        (searchesHidden ||
          !message.labelIds.some((id) =>
            GMAIL_HIDDEN_LABEL_IDS.includes(id),
          )) &&
        terms.every((term) =>
          term.startsWith("-")
            ? !this.matches(message, term.slice(1))
            : this.matches(message, term),
        ),
    );
  }

  private matches(
    { labelIds, internalDate, raw }: FakeGmailMessage,
    term: string,
  ) {
    const [operator = "", value = ""] = term.split(/:(.*)/);

    const headerHas = (name: string) =>
      (headerOf(raw, name) ?? "").toLowerCase().includes(value.toLowerCase());

    if (!term.includes(":")) {
      return raw.toString().toLowerCase().includes(term.toLowerCase());
    }

    switch (operator) {
      case "in":
        return (
          value === "anywhere" ||
          labelIds.includes(value === "drafts" ? "DRAFT" : value.toUpperCase())
        );

      case "is":
        return value === "read"
          ? !labelIds.includes("UNREAD")
          : labelIds.includes(value.toUpperCase());

      case "from":
        return headerHas("From");

      case "to":
        return headerHas("To");

      case "subject":
        return headerHas("Subject");

      case "label":
        return this.labels.some(
          ({ id, name }) =>
            name.toLowerCase() === value.toLowerCase() && labelIds.includes(id),
        );

      case "after":
        return internalDate > gmailTimestamp(value);

      case "before":
        return internalDate < gmailTimestamp(value);

      case "rfc822msgid":
        return headerOf(raw, "Message-ID") === `<${value}>`;

      default:
        throw new Error(`The fake Gmail server can't search for ${term}`);
    }
  }

  private listMessages(matches: FakeGmailMessage[], query: URLSearchParams) {
    const { items, nextPageToken } = page(
      matches.toReversed(),
      query.get("pageToken"),
    );

    return Response.json({
      messages: items.map((message) => this.minimal(message)),
      nextPageToken,
    });
  }

  private getMessage(id: string, query: URLSearchParams) {
    const message = this.messages.find((candidate) => candidate.id === id);

    if (message === undefined) {
      return gmailError(404, "Requested entity was not found.");
    }

    if (query.get("format") === "raw") {
      return Response.json({
        ...this.minimal(message),
        raw: message.raw.toString("base64url"),
      });
    }

    return Response.json(this.formatted(message, query));
  }

  private getThread(id: string, query: URLSearchParams) {
    const messages = this.thread(id);

    return messages.length === 0
      ? gmailError(404, "Requested entity was not found.")
      : Response.json({
          id,
          messages: messages.map((message) => this.formatted(message, query)),
        });
  }

  private formatted(message: FakeGmailMessage, query: URLSearchParams) {
    const requested = query.getAll("metadataHeaders");

    if (query.get("format") !== "full") {
      return this.described(
        message,
        requested.length === 0 ? GMAIL_DEFAULT_HEADERS : requested,
      );
    }

    const { payload, ...described } = this.described(
      message,
      headerNamesOf(message.raw),
    );

    return {
      ...described,
      payload: {
        ...payload,
        mimeType: "text/plain",
        body: {
          data: Buffer.from(bodyOf(message.raw)).toString("base64url"),
        },
      },
    };
  }

  private described(message: FakeGmailMessage, headerNames: string[]) {
    return {
      ...this.minimal(message),
      internalDate: String(message.internalDate),
      snippet: bodyOf(message.raw).slice(0, 100),
      payload: {
        headers: headerNames.flatMap((name) => {
          const value = headerOf(message.raw, name);

          return value === undefined ? [] : [{ name, value }];
        }),
      },
    };
  }

  private listDrafts(query: URLSearchParams) {
    const matches = new Set(this.search(query.get("q") ?? ""));

    return Response.json({
      drafts: this.drafts
        .filter(({ message }) => matches.has(message))
        .map(({ id, message }) => ({ id, message: this.minimal(message) })),
    });
  }

  private createDraft({ raw, threadId }: FakeGmailDraftMessage) {
    const message = this.add(
      Buffer.from(raw, "base64url"),
      ["DRAFT"],
      threadId,
    );

    const draft = { id: `d${message.id}`, message };

    this.drafts.push(draft);

    return Response.json({ id: draft.id, message: this.minimal(message) });
  }

  private sendDraft(id: string) {
    const draft = this.drafts.find((candidate) => candidate.id === id);

    if (draft === undefined) {
      return gmailError(404, "Requested entity was not found.");
    }

    this.drafts = this.drafts.filter((candidate) => candidate !== draft);
    draft.message.labelIds = ["SENT"];
    this.sent.push(draft.message);

    return Response.json(this.minimal(draft.message));
  }

  private createLabel(name: string) {
    if (
      this.labels.some(
        (label) => label.name.toLowerCase() === name.toLowerCase(),
      )
    ) {
      return gmailError(409, "Label name exists or conflicts");
    }

    const label: FakeGmailLabel = {
      id: `Label_${this.nextId++}`,
      name,
      type: "user",
    };

    this.labels.push(label);

    return Response.json(label);
  }

  private modify(
    messages: FakeGmailMessage[],
    { addLabelIds = [], removeLabelIds = [] }: FakeGmailLabelChanges,
  ) {
    const known = new Set(this.labels.map(({ id }) => id));

    if ([...addLabelIds, ...removeLabelIds].some((id) => !known.has(id))) {
      return gmailError(400, "Invalid label");
    }

    for (const message of messages) {
      message.labelIds = [
        ...new Set([...message.labelIds, ...addLabelIds]),
      ].filter((id) => !removeLabelIds.includes(id));
    }

    this.historyId += 1;

    return Response.json({});
  }

  private minimal({ id, threadId, labelIds }: FakeGmailMessage) {
    return { id, threadId, labelIds };
  }
}

export const gmailServer = new FakeGmailServer();

/** Stands in for an unreachable Redis, so every watch read and write falls back to MongoDB. */
export class OfflineRedis {
  public constructor() {
    return new Proxy(this, {
      get: (target, property) =>
        property === "on"
          ? target.on
          : async () => {
              throw new Error("Redis is offline in tests");
            },
    });
  }

  public on() {
    return undefined;
  }
}

export const releasedHolders = new Set<string>();

export const holderKey = ({ requester, id }: ConnectionHolder) =>
  `${requester}/${id}`;

export const awaitingHolders = new Set<string>();

const assertHolding = (holder: ConnectionHolder) => {
  if (awaitingHolders.has(holderKey(holder))) {
    throw new AccessRequiredError(
      "email",
      "The provider no longer honors the grant",
    );
  }

  if (releasedHolders.has(holderKey(holder))) {
    throw new ConnectionRevokedError(
      "email",
      "The account isn't connected for this task",
    );
  }
};

export const GMAIL_CREDENTIALS = {
  option: "gmail",
  account: undefined,
  token: "google-test-token",
} as const;

export const OUTLOOK_CREDENTIALS = {
  option: "outlook",
  account: { id: "tenant-1.user-1", name: OWN_ADDRESS },
  token: "microsoft-test-token",
} as const;

/**
 * Stands in for `emailConnection`, where every holder uses a Gmail account and has access until it's
 * released or its key is added to `releasedHolders`, and waits on its human while its key is in `awaitingHolders`.
 */
export const fakeEmailConnection = {
  kind: "any-of",
  provider: "email",
  label: "email account",
  scopes: [],
  options: {},
  authorize: async () => undefined,
  credentials: async (holder: ConnectionHolder) => {
    assertHolding(holder);

    return GMAIL_CREDENTIALS;
  },
  token: async (holder: ConnectionHolder) => {
    assertHolding(holder);

    return GMAIL_CREDENTIALS.token;
  },
  account: async (holder: ConnectionHolder) => {
    assertHolding(holder);

    return undefined;
  },
  release: async (holder: ConnectionHolder) => {
    releasedHolders.add(holderKey(holder));
  },
  watch: () => () => undefined,
};
