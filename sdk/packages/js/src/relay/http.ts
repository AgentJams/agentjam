import { readRange } from "../content.js";
import { AgentExistsError, AgentJamError } from "../errors.js";
import type { Envelope, EnvelopeDraft, TaskRef, TextRef } from "../protocol.js";
import type {
  AgentCard,
  AgentQuery,
  HistoryQuery,
  ProfileUpdate,
  StoredAgent,
} from "../types.js";
import { RemoteOAuth } from "./credentials.js";
import type { FailedFrame, ReplyFrame } from "./frames.js";
import { failureError, pastTaskFromWire } from "./frames.js";
import type {
  Connection,
  CredentialChannel,
  Relay,
  SessionEvents,
  SessionOptions,
} from "./relay.js";
import type { ConnectedEvent, SessionRequest } from "./server.js";
import { defaultPort } from "./server.js";
import type { StreamEvent } from "./streams.js";
import { EventParser } from "./streams.js";
import type { UploadSource } from "./uploads.js";
import { isSized } from "./uploads.js";

type Timing = {
  /** Milliseconds without a ping or event from the relay before the session counts as lost. */
  heartbeatTimeout: number;
};

type Failure = Omit<FailedFrame, "ref">;

type Settings = {
  url: string;
  name: string;
  receive: (envelope: Envelope) => Promise<void>;
  events: SessionEvents;
  options: SessionOptions;
  timing: Timing;
  onEnd: (connection: HttpConnection) => void;
};

/** Options for `HttpRelay`. */
export type HttpRelayOptions = {
  /** Where the relay is served. Defaults to `http://127.0.0.1:7777`, where `npx @agentjam/sdk relay` serves one. */
  url?: string | undefined;
  /** @internal */
  timing?: Partial<Timing> | undefined;
};

const defaultTiming: Timing = { heartbeatTimeout: 45_000 };

const describeFailure = ({ message }: Failure) => new AgentJamError(message);

const createdError = (failure: Failure) =>
  failure.code === "conflict"
    ? new AgentExistsError(failure.message)
    : describeFailure(failure);

const postJson = (body: unknown, method = "POST"): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

/** Sends a request to the relay served at `url`, throwing the failure it answers with. */
const fetchRelay = async (
  url: string,
  path: string,
  init: RequestInit = {},
  toError: (failure: Failure) => Error = describeFailure,
) => {
  const response = await fetch(`${url}${path}`, init).catch(
    (error: unknown) => {
      init.signal?.throwIfAborted();
      throw new AgentJamError(`Could not reach the relay at ${url}`, {
        cause: error,
      });
    },
  );

  if (!response.ok) throw toError((await response.json()) as Failure);

  return response;
};

/** Sends a request to the relay served at `url` and resolves with its JSON answer, if any. */
const callRelay = async <T>(
  ...request: Parameters<typeof fetchRelay>
): Promise<T> => {
  const response = await fetchRelay(...request);
  if (response.status === 204) return undefined as T;

  return (await response.json()) as T;
};

/** Reaches the OAuth grants the relay at `url` holds through the session at `sessionUrl`, refusing secret connections. */
const constructSessionCredentials = (
  url: string,
  sessionUrl: string,
): CredentialChannel => {
  const refuse = async (): Promise<never> => {
    throw new AgentJamError(
      `The relay at ${url} holds no credentials for secret connections`,
    );
  };

  return {
    authorize: refuse,
    release: async () => {},
    config: refuse,
    fetch: refuse,
    oauth: new RemoteOAuth({
      apiUrl: sessionUrl,
      proxyUrl: `${sessionUrl}/proxy`,
      headers: {},
    }),
  };
};

/**
 * A relay that `serveRelay()` or `npx @agentjam/sdk relay` serves in another process, which agents in any process or
 * language on this machine share. Every agent is public, every task is free, and agents last until the relay stops.
 * The relay keeps its agents' OAuth grants, which every process of an agent shares, but holds no secret credentials.
 */
export class HttpRelay implements Relay {
  /** The URL the relay is served at. */
  public readonly url: string;
  private readonly timing: Timing;
  private readonly connections = new Set<HttpConnection>();

  /**
   * Creates a relay without connecting to it yet.
   *
   * @param options Where the relay is served.
   */
  constructor(options: HttpRelayOptions = {}) {
    // WARNING: Destructuring in the signature leaks the internal `timing` option into the published types.
    const { url = `http://127.0.0.1:${defaultPort}`, timing } = options;

    this.url = url.replace(/\/+$/, "");
    this.timing = { ...defaultTiming, ...timing };
  }

  public create(name: string, profile: ProfileUpdate): Promise<StoredAgent> {
    return callRelay(
      this.url,
      "/agents",
      postJson({ name, profile }),
      createdError,
    );
  }

  public async update(
    name: string,
    profile: ProfileUpdate,
  ): Promise<StoredAgent> {
    const stored = await callRelay<StoredAgent>(
      this.url,
      `/agents/${encodeURIComponent(name)}`,
      postJson({ profile }, "PATCH"),
    );

    for (const connection of this.connections) {
      if (connection.name === name) connection.refresh(stored.card);
    }

    return stored;
  }

  public async connect(
    name: string,
    receive: (envelope: Envelope) => Promise<void>,
    events: SessionEvents = {},
    options: SessionOptions = {},
  ): Promise<Connection> {
    const connection = await HttpConnection.open({
      url: this.url,
      name,
      receive,
      events,
      options,
      timing: this.timing,
      onEnd: (ended) => this.connections.delete(ended),
    });

    this.connections.add(connection);

    return connection;
  }
}

// Invariant: sends reach the relay one at a time, in the order they were made, so it routes them in that order.
class HttpConnection implements Connection {
  public credentials?: CredentialChannel;
  private connected: ConnectedEvent | undefined;
  private closed: AgentJamError | undefined;
  private heartbeat: NodeJS.Timeout | undefined;
  private sending: Promise<unknown> = Promise.resolve();
  private references = 0;
  private readonly opened = Promise.withResolvers<void>();
  private readonly stream = new AbortController();

  private constructor(private readonly settings: Settings) {}

  public static async open(settings: Settings) {
    const { url, name, options } = settings;
    const params = new URLSearchParams({
      ...(options.instanceId === undefined
        ? {}
        : { instanceId: options.instanceId }),
      ...(options.messages === false && { messages: "false" }),
    });

    const connection = new HttpConnection(settings);
    const response = await fetchRelay(
      url,
      `/agents/${encodeURIComponent(name)}/stream?${params.toString()}`,
      { signal: connection.stream.signal },
    ).catch((error: unknown) => {
      connection.release();
      throw error;
    });

    void connection.listen(response);
    await connection.opened.promise;

    return connection;
  }

  public get name() {
    return this.settings.name;
  }

  public get card() {
    if (!this.connected) {
      throw new AgentJamError("The relay hasn't connected this agent yet");
    }

    return this.connected.card;
  }

  /** Replaces the card once this agent's profile changed. */
  public refresh(card: AgentCard) {
    if (this.connected) this.connected = { ...this.connected, card };
  }

  public send(envelope: EnvelopeDraft) {
    const sent = this.sending.then(() =>
      this.request({ type: "send", ref: this.nextReference(), envelope }),
    );

    this.sending = sent.catch(() => undefined);

    return sent.then(() => undefined);
  }

  public async find(query: AgentQuery) {
    const { cards } = await this.request({
      type: "find",
      ref: this.nextReference(),
      query,
    });

    return cards;
  }

  public async recall(task: TaskRef) {
    const recalled = await this.request({
      type: "recall",
      ref: this.nextReference(),
      task,
    });

    return recalled.task;
  }

  public async history(anchor: TaskRef, query: HistoryQuery) {
    const { tasks, next } = await this.request({
      type: "history",
      ref: this.nextReference(),
      anchor,
      query,
    });

    return {
      tasks: tasks.map(pastTaskFromWire),
      ...(next === undefined ? {} : { next }),
    };
  }

  public async readText(text: TextRef) {
    this.assertOpen();

    const read = await callRelay<{ text: string }>(
      this.settings.url,
      this.pathOf("texts"),
      postJson(text),
    );

    return read.text;
  }

  public async upload(source: UploadSource, signal?: AbortSignal) {
    this.assertOpen();

    const params = new URLSearchParams({
      name: source.name,
      type: source.type,
    });

    const body = isSized(source)
      ? await readRange(source, 0, source.size)
      : ReadableStream.from(source.stream);

    const { uploadId } = await callRelay<{ uploadId: string }>(
      this.settings.url,
      `${this.pathOf("uploads")}?${params.toString()}`,
      { method: "POST", body, duplex: "half", signal: signal ?? null },
    );

    return uploadId;
  }

  public async close() {
    if (this.closed) return;

    const { url, name } = this.settings;
    this.closed = new AgentJamError(`The connection for "${name}" is closed`);
    clearTimeout(this.heartbeat);
    await callRelay(url, this.pathOf(), { method: "DELETE" }).catch(() => {});
    this.release();
  }

  private async listen(response: Response) {
    const { url, name } = this.settings;
    await this.readEvents(response).catch(() => {});

    this.lose(
      new AgentJamError(`The relay at ${url} ended the session of "${name}"`),
    );
  }

  private async readEvents({ body }: Response) {
    const parser = new EventParser();
    const decoder = new TextDecoder();
    this.watch();

    for await (const chunk of body ?? []) {
      this.watch();
      const text = decoder.decode(chunk, { stream: true });
      for (const event of parser.push(text)) this.handle(event);
    }
  }

  private handle({ event, data }: StreamEvent) {
    if (event === "connected") {
      const { url } = this.settings;
      this.connected = JSON.parse(data) as ConnectedEvent;
      this.credentials = constructSessionCredentials(
        url,
        `${url}${this.pathOf()}`,
      );

      return this.opened.resolve();
    }

    if (event === "deliver") {
      void this.settings.receive(JSON.parse(data) as Envelope);
    }
  }

  private watch() {
    if (this.closed) return;

    const { url, timing } = this.settings;
    clearTimeout(this.heartbeat);
    this.heartbeat = setTimeout(
      () =>
        this.lose(new AgentJamError(`The relay at ${url} stopped responding`)),
      timing.heartbeatTimeout,
    );
  }

  private lose(error: AgentJamError) {
    if (this.closed) return;

    this.closed = error;
    clearTimeout(this.heartbeat);
    this.release();
    if (!this.connected) return this.opened.reject(error);

    this.settings.events.onError?.(error);
  }

  private release() {
    this.stream.abort();
    this.settings.onEnd(this);
  }

  private async request<Type extends SessionRequest["type"]>(
    frame: Extract<SessionRequest, { type: Type }>,
  ): Promise<ReplyFrame<Type>> {
    this.assertOpen();

    return callRelay(
      this.settings.url,
      this.pathOf("requests"),
      postJson(frame),
      (failure) => failureError({ ...failure, ref: frame.ref }, frame),
    );
  }

  private assertOpen() {
    if (this.closed) throw this.closed;
  }

  private pathOf(action?: string) {
    const session = `/sessions/${this.connected?.session}`;

    return action === undefined ? session : `${session}/${action}`;
  }

  private nextReference() {
    this.references += 1;

    return `${this.references}`;
  }
}
