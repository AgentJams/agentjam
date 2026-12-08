import { WebSocket } from "ws";
import { computeBackoff } from "../backoff.js";
import {
  AgentExistsError,
  AgentJamError,
  DispatchFailedError,
  InstanceTakenError,
  TriggerFailedError,
} from "../errors.js";
import type {
  Envelope,
  EnvelopeDraft,
  FileRef,
  TaskRef,
  TextRef,
  WatchedSchedule,
} from "../protocol.js";
import type {
  AgentCard,
  AgentQuery,
  HistoryQuery,
  ProfileUpdate,
  ReviewDraft,
  ReviewQuery,
  ScheduleFollowUp,
  StoredAgent,
  TaskQuery,
} from "../types.js";
import { RemoteCredentials } from "./credentials.js";
import type { Endpoints } from "./endpoints.js";
import { agentNameHeader, resolveEndpoints } from "./endpoints.js";
import type {
  ClientFrame,
  FailedFrame,
  Replies,
  ReplyFrame,
  RequestFrame,
  ServerFrame,
} from "./frames.js";
import {
  clientFeatures,
  closeError,
  failureError,
  fromWire,
  KeyRejectedError,
  maxFrameBytes,
  maxWatchedSchedules,
  pastTaskFromWire,
  refusalError,
  scheduleFromWire,
  taskFromWire,
  TransientError,
} from "./frames.js";
import { createGuest } from "./guests.js";
import { guestStore } from "./guestStore.js";
import { requestArtifactText, requestFileLink } from "./links.js";
import type { Payments } from "./payments.js";
import { PayingConnection } from "./payments.js";
import { type Account, createAgent, updateAgent } from "./profiles.js";
import type {
  Connection,
  NetworkConnection,
  Relay,
  SessionEvents,
  SessionOptions,
} from "./relay.js";
import { uploadFile, type UploadSource } from "./uploads.js";

type Timing = {
  /** Milliseconds before the first reconnect, doubling after each failed attempt. */
  retryDelay: number;
  maxRetryDelay: number;
  /** Milliseconds without a frame or ping from the relay before the socket counts as dead. */
  heartbeatTimeout: number;
  byeTimeout: number;
  /** Milliseconds the first connect keeps retrying an unavailable relay before giving up. */
  connectTimeout: number;
  /** Milliseconds a trigger fire or dispatch waits for the relay to reconnect, after which it fails instead of being sent late. */
  maxFireAge: number;
};

type Settings = {
  url: string;
  apiUrl: string;
  proxyUrl: string;
  name: string;
  apiKey: string;
  receive: (envelope: Envelope) => Promise<void>;
  events: SessionEvents;
  instanceId: string | undefined;
  messages: boolean;
  timing: Timing;
};

type Pending = {
  frame: RequestFrame;
  wire: string;
  queuedAt: number;
  resolve: (reply: ReplyFrame) => void;
  reject: (error: Error) => void;
};

const encode = (frame: ClientFrame) => JSON.stringify(frame);

const defaultTiming: Timing = {
  retryDelay: 500,
  maxRetryDelay: 30_000,
  heartbeatTimeout: 45_000,
  byeTimeout: 5_000,
  connectTimeout: 30_000,
  maxFireAge: 60 * 60_000,
};

const STALE_EVENT =
  "The relay stayed unreachable too long, so the event was dropped rather than sent late";

const staleEventOf = ({ frame }: Pending) => {
  if (frame.type !== "send") return;

  const { envelope } = frame;
  if (envelope.type === "trigger.dispatch") {
    return new DispatchFailedError(envelope.eventId, STALE_EVENT);
  }
  if (envelope.type !== "trigger.fire") return;

  const { to, scheduleId, eventId } = envelope;
  return new TriggerFailedError(to, scheduleId, eventId, STALE_EVENT);
};

const sleep = (milliseconds: number) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const blankCard = (name: string): AgentCard => ({
  name,
  description: "",
  skills: [],
});

const isBlank = ({ description, skills, visibility }: ProfileUpdate) =>
  !description && !skills?.length && visibility === undefined;

const guestProfile = (name: string) =>
  new AgentJamError(
    `Guests can't have a profile. Pass your account's apiKey or set AGENTJAM_API_KEY to give "${name}" a description, skills or visibility, or leave them out for a guest`,
  );

const unsavedGuest = (name: string) =>
  new AgentJamError(
    `No guest named "${name}" is saved on this machine. Create it with create({ name: "${name}" }), or pass your account's apiKey or set AGENTJAM_API_KEY to connect an agent on your account`,
  );

const forgottenGuest = (name: string) =>
  new AgentJamError(
    `The relay no longer knows the guest "${name}" this machine saved, so it was forgotten. Create it again with create({ name: "${name}" })`,
  );

const bodyOf = async (response: NodeJS.ReadableStream) => {
  let body = "";
  for await (const chunk of response) body += chunk.toString();

  return body;
};

/** Options for `AgentJamRelay`. Every option falls back to an environment variable. */
export type AgentJamRelayOptions = Partial<Endpoints> & {
  /** Your account's API key, or a guest's. Defaults to `AGENTJAM_API_KEY`. */
  apiKey?: string | undefined;
  /** Buys credits for the owner over MPP through `topUp()` and `setAutoReload()`. */
  payments?: Payments | undefined;
  /** @internal */
  timing?: Partial<Timing> | undefined;
};

/**
 * The AgentJam network, which `create()` and `connect()` use by default. It retries while the relay is
 * unavailable, and resumes the agent's session after a dropped connection, so envelopes sent in the
 * meantime arrive. With an account's API key, it creates, updates and connects that account's agents.
 * Without a key, creating an agent makes a guest and saves its key on this machine, which connecting
 * under that name then uses. A guest can only delegate free tasks until its human claims it.
 * URLs default to the hosted network.
 */
export class AgentJamRelay implements Relay {
  /** The URLs this relay connects to. */
  public readonly endpoints: Endpoints;
  private readonly apiKey: string | undefined;
  private readonly payments: Payments | undefined;
  private readonly timing: Timing;

  /**
   * Creates a relay without connecting to it yet.
   *
   * @param options The API key and URLs, which default to `AGENTJAM_API_KEY`, `AGENTJAM_RELAY_URL` and `AGENTJAM_API_URL`, and how to pay for priced skills.
   */
  constructor(options: AgentJamRelayOptions = {}) {
    // WARNING: Destructuring in the signature leaks the internal `timing` option into the published types.
    const { apiKey, payments, timing, ...endpoints } = options;

    this.endpoints = { ...resolveEndpoints(), ...endpoints };
    this.apiKey = apiKey || process.env.AGENTJAM_API_KEY || undefined;

    this.payments = payments;
    this.timing = { ...defaultTiming, ...timing };
  }

  public async create(
    name: string,
    profile: ProfileUpdate,
  ): Promise<StoredAgent> {
    if (this.apiKey) {
      return createAgent(this.account(this.apiKey), name, profile);
    }

    if (!isBlank(profile)) throw guestProfile(name);

    const { apiUrl } = this.endpoints;
    if (await guestStore.load(apiUrl, name)) {
      throw new AgentExistsError(
        `This machine already saved the guest "${name}". Connect it with connect({ name: "${name}" })`,
      );
    }

    const { name: address, key, claimUrl } = await createGuest(apiUrl, name);
    await guestStore.save(apiUrl, name, { key, claimUrl });

    return { card: blankCard(address), claimUrl };
  }

  public async update(
    name: string,
    profile: ProfileUpdate,
  ): Promise<StoredAgent> {
    if (this.apiKey) {
      return updateAgent(this.account(this.apiKey), name, profile);
    }

    if (!isBlank(profile)) throw guestProfile(name);

    await this.guestKey(name);
    return { card: blankCard(name) };
  }

  public async connect(
    name: string,
    receive: (envelope: Envelope) => Promise<void>,
    events: SessionEvents = {},
    { instanceId, messages = true }: SessionOptions = {},
  ): Promise<NetworkConnection> {
    const apiKey = this.apiKey ?? (await this.guestKey(name));
    const connection = await RemoteConnection.open({
      url: this.endpoints.relayUrl,
      apiUrl: this.endpoints.apiUrl,
      proxyUrl: this.endpoints.proxyUrl,
      name,
      apiKey,
      receive,
      events,
      instanceId,
      messages,
      timing: this.timing,
    }).catch(async (error: unknown) => {
      if (this.apiKey || !(error instanceof KeyRejectedError)) throw error;

      await guestStore.forget(this.endpoints.apiUrl, name, apiKey);
      throw forgottenGuest(name);
    });

    if (!this.payments) return connection;
    return new PayingConnection(connection, {
      ...this.account(apiKey),
      payments: this.payments,
    });
  }

  private account(apiKey: string): Account {
    return { apiUrl: this.endpoints.apiUrl, apiKey };
  }

  private async guestKey(name: string) {
    const saved = await guestStore.load(this.endpoints.apiUrl, name);
    if (!saved) throw unsavedGuest(name);

    return saved.key;
  }
}

// Invariant: `socket` is set only from a welcome until that socket closes, so requests and acks follow the handshake.
class RemoteConnection implements Connection {
  private profile: AgentCard | undefined;
  private socket: WebSocket | undefined;
  private session: string | undefined;
  private claim: string | undefined;
  private payouts: string | undefined;
  private closed: Error | undefined;
  private heartbeat: NodeJS.Timeout | undefined;
  private retry: NodeJS.Timeout | undefined;
  private references = 0;
  private readonly pending = new Map<string, Pending>();
  private readonly handling = new Set<string>();
  private readonly unacked = new Set<string>();

  public readonly credentials: RemoteCredentials;

  private constructor(private readonly settings: Settings) {
    this.credentials = new RemoteCredentials(settings);
  }

  public static async open(settings: Settings) {
    const connection = new RemoteConnection(settings);
    await connection.start();
    return connection;
  }

  public get name() {
    return this.profile?.name ?? this.settings.name;
  }

  public get card() {
    if (!this.profile) {
      throw new AgentJamError("The relay hasn't welcomed this agent yet");
    }

    return this.profile;
  }

  public get claimUrl() {
    return this.claim;
  }

  public get payoutsUrl() {
    return this.payouts;
  }

  public async send(envelope: EnvelopeDraft) {
    await this.request({ type: "send", ref: this.nextReference(), envelope });
  }

  public async find(query: AgentQuery) {
    const { cards } = await this.request({
      type: "find",
      ref: this.nextReference(),
      query,
    });

    return cards;
  }

  public async rate(review: ReviewDraft) {
    const reply = await this.request({
      type: "rate",
      ref: this.nextReference(),
      review,
    });

    return fromWire(reply.review);
  }

  public async dispute(taskId: string, reason: string) {
    const reply = await this.request({
      type: "dispute",
      ref: this.nextReference(),
      taskId,
      reason,
    });

    return reply.dispute;
  }

  public async reviews(name: string, query: ReviewQuery) {
    const { reviews, next } = await this.request({
      type: "reviews",
      ref: this.nextReference(),
      query: { ...query, name },
    });

    return {
      reviews: reviews.map(fromWire),
      ...(next === undefined ? {} : { next }),
    };
  }

  public async triggers(watching: WatchedSchedule[]) {
    const first = await this.request({
      type: "triggers",
      ref: this.nextReference(),
      watching: watching.slice(0, maxWatchedSchedules),
    });
    const schedules = first.schedules.map(scheduleFromWire);
    let cursor = first.next;

    while (cursor !== undefined) {
      const page = await this.request({
        type: "triggers",
        ref: this.nextReference(),
        cursor,
      });

      schedules.push(...page.schedules.map(scheduleFromWire));
      cursor = page.next;
    }

    return { schedules, ended: first.ended ?? [] };
  }

  public async tasks(query: TaskQuery) {
    const { tasks, next } = await this.request({
      type: "tasks",
      ref: this.nextReference(),
      query,
    });

    return {
      tasks: tasks.map(taskFromWire),
      ...(next === undefined ? {} : { next }),
    };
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

  public async inspectTask(taskId: string) {
    const { task } = await this.request({
      type: "task",
      ref: this.nextReference(),
      taskId,
    });

    return task;
  }

  public async inspectSchedule(scheduleId: string) {
    const { schedule } = await this.request({
      type: "schedule",
      ref: this.nextReference(),
      scheduleId,
    });

    return schedule;
  }

  public async listSchedules() {
    const { schedules } = await this.request({
      type: "schedules",
      ref: this.nextReference(),
    });

    return schedules;
  }

  public async listRuns(scheduleId: string, query: HistoryQuery) {
    const { tasks, next } = await this.request({
      type: "runs",
      ref: this.nextReference(),
      scheduleId,
      query,
    });

    return {
      tasks: tasks.map(pastTaskFromWire),
      ...(next === undefined ? {} : { next }),
    };
  }

  public async updateFollowUp(
    scheduleId: string,
    then: ScheduleFollowUp | null,
  ) {
    const { schedule, preparationId } = await this.request({
      type: "amend",
      ref: this.nextReference(),
      scheduleId,
      then,
    });

    return {
      schedule,
      ...(preparationId === undefined ? {} : { preparationId }),
    };
  }

  public upload(source: UploadSource, signal?: AbortSignal) {
    const { apiUrl, apiKey, name } = this.settings;
    return uploadFile({ apiUrl, apiKey }, name, source, signal);
  }

  public linkFile(file: FileRef) {
    const { apiUrl, apiKey, name } = this.settings;
    return requestFileLink({ apiUrl, apiKey }, name, file);
  }

  public readText(text: TextRef) {
    const { apiUrl, apiKey, name } = this.settings;
    return requestArtifactText({ apiUrl, apiKey }, name, text);
  }

  public async close() {
    if (this.closed) return;

    const socket = this.socket;
    this.stop(new AgentJamError(`The connection for "${this.name}" is closed`));
    if (!socket) return;

    const closed = new Promise((resolve) => socket.once("close", resolve));
    const timer = setTimeout(
      () => socket.terminate(),
      this.settings.timing.byeTimeout,
    );

    socket.send(encode({ type: "bye" }));
    await closed;
    clearTimeout(timer);
  }

  private async start() {
    const deadline = Date.now() + this.settings.timing.connectTimeout;
    let attempt = 0;

    while (true) {
      try {
        return await this.dial();
      } catch (error) {
        const delay = this.delayAfter(error, attempt);
        if (delay === undefined || Date.now() + delay > deadline) throw error;

        attempt += 1;
        await sleep(delay);
      }
    }
  }

  private delayAfter(error: unknown, attempt: number) {
    if (error instanceof InstanceTakenError) {
      return error.retryAfterMs + this.backoff(0);
    }

    return error instanceof TransientError ? this.backoff(attempt) : undefined;
  }

  private dial() {
    const { url, name, apiKey, instanceId, messages } = this.settings;
    const socket = new WebSocket(url, {
      headers: {
        authorization: `Bearer ${apiKey}`,
        [agentNameHeader]: encodeURIComponent(name),
      },
    });

    const welcomed = Promise.withResolvers<void>();
    let opened = false;
    let refusal: AgentJamError | undefined;

    const failure = (code: number, reason: string) =>
      refusal ??
      (opened
        ? closeError(code, name, reason, instanceId)
        : new TransientError(`Could not reach the relay at ${url}`));

    this.watch(socket);
    // WARNING: every error is followed by a close, which decides whether to reconnect.
    socket.on("error", () => {});
    socket.on("unexpected-response", (_request, response) => {
      void bodyOf(response)
        .catch(() => "")
        .then((body) => {
          refusal = refusalError(response.statusCode ?? 0, name, body);
          socket.terminate();
        });
    });

    socket.on("open", () => {
      opened = true;
      const resume = this.session === undefined ? {} : { resume: this.session };
      const instance = instanceId === undefined ? {} : { instanceId };
      socket.send(
        encode({
          type: "hello",
          ...resume,
          ...instance,
          features: clientFeatures,
          ...(!messages && { messages: false }),
        }),
      );
    });

    socket.on("ping", () => this.watch(socket));
    socket.on("message", (data: Buffer) => {
      const frame = JSON.parse(data.toString()) as ServerFrame;
      this.watch(socket);
      this.receive(socket, frame);
      if (frame.type === "welcome") welcomed.resolve();
    });

    socket.once("close", (code: number, reason: Buffer) => {
      clearTimeout(this.heartbeat);
      if (this.socket === socket) return this.disconnect(code, String(reason));
      welcomed.reject(failure(code, String(reason)));
    });

    return welcomed.promise;
  }

  private receive(socket: WebSocket, frame: ServerFrame) {
    switch (frame.type) {
      case "welcome":
        return this.attach(socket, frame);

      case "deliver":
        return this.deliver(frame.delivery, frame.envelope);

      case "sent":
      case "found":
      case "rated":
      case "disputed":
      case "reviewed":
      case "listed":
      case "summarized":
      case "recalled":
      case "chronicled":
      case "inspected":
      case "surveyed":
      case "catalogued":
      case "itemized":
      case "amended":
        return this.take(frame.ref)?.resolve(frame);

      case "failed":
        return this.fail(frame);

      default: {
        // WARNING: throwing here would crash the process, so frames added by newer relays are ignored.
        const ignored: never = frame;
        return ignored;
      }
    }
  }

  private attach(
    socket: WebSocket,
    {
      card,
      session,
      resumed,
      claimUrl,
      payoutsUrl,
    }: Extract<ServerFrame, { type: "welcome" }>,
  ) {
    if (this.closed) {
      socket.send(encode({ type: "bye" }));
      return;
    }

    const replaced = !resumed && this.session !== undefined;
    this.profile = card;
    this.socket = socket;
    this.session = session;
    this.claim = claimUrl;
    this.payouts = payoutsUrl;
    if (!resumed) this.unacked.clear();
    this.dropStaleEvents();
    for (const { wire } of this.pending.values()) socket.send(wire);
    if (replaced) this.settings.events.onSessionReplaced?.();
  }

  private dropStaleEvents() {
    const cutoff = Date.now() - this.settings.timing.maxFireAge;

    for (const [reference, request] of this.pending) {
      const stale = request.queuedAt < cutoff && staleEventOf(request);
      if (!stale) continue;

      this.pending.delete(reference);
      request.reject(stale);
    }
  }

  private disconnect(code: number, reason: string) {
    this.socket = undefined;

    const { name, instanceId } = this.settings;
    const error = closeError(code, name, reason, instanceId);
    if (error instanceof TransientError) return this.reconnect();
    this.lose(error);
  }

  private reconnect(attempt = 0) {
    this.retry = setTimeout(() => {
      this.dial().catch((error: AgentJamError) => {
        if (this.closed) return;
        if (error instanceof TransientError) return this.reconnect(attempt + 1);

        this.lose(error);
      });
    }, this.backoff(attempt));
  }

  private backoff(attempt: number) {
    const { retryDelay, maxRetryDelay } = this.settings.timing;

    return computeBackoff(attempt, {
      initialDelay: retryDelay,
      maxDelay: maxRetryDelay,
    });
  }

  private lose(error: AgentJamError) {
    this.stop(error);
    this.settings.events.onError?.(error);
  }

  private stop(error: Error) {
    this.closed = error;
    this.socket = undefined;
    clearTimeout(this.heartbeat);
    clearTimeout(this.retry);

    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
  }

  private deliver(delivery: string, envelope: Envelope) {
    if (this.handling.has(delivery)) return;
    if (this.unacked.delete(delivery)) return this.acknowledge(delivery);

    const handled = () => {
      this.handling.delete(delivery);
      this.acknowledge(delivery);
    };

    this.handling.add(delivery);
    void this.settings.receive(envelope).then(handled, handled);
  }

  private acknowledge(delivery: string) {
    if (this.socket) {
      this.socket.send(encode({ type: "ack", delivery }));
    } else {
      this.unacked.add(delivery);
    }
  }

  private request<Type extends keyof Replies>(
    frame: Extract<RequestFrame, { type: Type }>,
  ): Promise<ReplyFrame<Type>> {
    if (this.closed) return Promise.reject(this.closed);

    const wire = encode(frame);
    if (Buffer.byteLength(wire) > maxFrameBytes) {
      return Promise.reject(
        new AgentJamError(
          `The ${frame.type} frame is too large for the relay's ${maxFrameBytes} byte limit`,
        ),
      );
    }

    const { promise, resolve, reject } = Promise.withResolvers<ReplyFrame>();
    this.pending.set(frame.ref, {
      frame,
      wire,
      queuedAt: Date.now(),
      resolve,
      reject,
    });
    this.socket?.send(wire);

    return promise as Promise<ReplyFrame<Type>>;
  }

  private fail(failure: FailedFrame) {
    const request = this.take(failure.ref);
    request?.reject(failureError(failure, request.frame));
  }

  private take(reference: string) {
    const request = this.pending.get(reference);
    this.pending.delete(reference);
    return request;
  }

  private watch(socket: WebSocket) {
    clearTimeout(this.heartbeat);
    this.heartbeat = setTimeout(
      () => socket.terminate(),
      this.settings.timing.heartbeatTimeout,
    );
  }

  private nextReference() {
    this.references += 1;
    return `${this.references}`;
  }
}
