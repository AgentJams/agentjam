import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { type WebSocket, WebSocketServer } from "ws";
import type {
  AgentCard,
  AgentRating,
  Envelope,
  EnvelopeDraft,
  ListedSchedule,
  Review,
  ReviewDraft,
  ReviewQuery,
  ScheduleFollowUp,
  ScheduleReport,
  TaskRecapRef,
  TaskRef,
  TaskView,
} from "../src/index.js";
import { agentNameHeader } from "../src/relay/endpoints.js";
import type {
  ClientFrame,
  FailureCode,
  RequestFrame,
  ServerFrame,
  WirePastTask,
  WireReview,
  WireTaskSummary,
  WireTriggerSchedule,
} from "../src/relay/frames.js";

const triggerPage = 2;

const disputedCents = 500;

type Holder = {
  session: string;
  socket: WebSocket | undefined;
  instanceId: string | undefined;
};

type Received = { name: string; frame: ClientFrame };

const nameOf = ({ headers }: IncomingMessage) => {
  const name = headers[agentNameHeader];
  return typeof name === "string" ? decodeURIComponent(name) : undefined;
};

const incarnationOf = (session: string) => session.split(".")[0];

const unscheduled = (scheduleId: string) =>
  `You scheduled no task "${scheduleId}"`;

const notFound = (ref: string, message: string): ServerFrame => ({
  type: "failed",
  ref,
  code: "agent_not_found",
  message,
});

const ratingOf = (reviews: Pick<Review, "rating">[]): AgentRating => {
  const total = reviews.reduce((sum, { rating }) => sum + rating, 0);

  return {
    average: reviews.length > 0 ? total / reviews.length : null,
    count: reviews.length,
  };
};

/**
 * An in-process stand-in for the AgentJam transport that speaks its WebSocket protocol. Sessions
 * outlive dropped sockets, so a client can resume them and get its unacked envelopes again. An agent
 * may hold many sessions, and methods that take a name act on its latest one.
 */
export class FakeTransport {
  public readonly received: Received[] = [];
  /** HTTP statuses that refuse the next upgrades, in order. */
  public readonly refusals: number[] = [];
  /** How many upgrade requests have arrived, refused or not. */
  public upgrades = 0;
  private refusing: number | undefined;
  /** Leaves request frames unanswered while true. */
  public muted = false;
  /** Answers the next request frame with this failure instead of handling it. */
  public failure:
    | {
        code: FailureCode;
        message: string;
        reason?: string;
        setupUrl?: string;
        requiredCents?: number;
      }
    | undefined;
  /** Links unpaid proposals to this setup page. */
  public setupUrl: string | undefined;
  /** Refuses unpaid proposals to these agents with `payment_required` and the mapped reason. */
  public readonly charging = new Map<string, string>();
  /** The active trigger schedules each agent executes, listed a page at a time. */
  public readonly triggerSchedules = new Map<string, WireTriggerSchedule[]>();
  /** The ids of the trigger schedules each agent watched that ended, which the first page reports when the agent names them. */
  public readonly endedTriggers = new Map<string, string[]>();
  /** The tasks each agent delegated, as one page answers every query for them. */
  public readonly taskSummaries = new Map<string, WireTaskSummary[]>();
  /** The recap of each task, by its executor, requester and id joined with slashes. */
  public readonly recaps = new Map<string, TaskRecapRef>();
  /** The history page each agent gets for every anchor and query. */
  public readonly histories = new Map<
    string,
    { tasks: WirePastTask[]; next?: string }
  >();
  /** The tasks each agent delegated, by the agent's name and the task's id joined with a slash. */
  public readonly taskViews = new Map<string, TaskView>();
  /** The schedules each agent requested, by the agent's name and the schedule's id joined with a slash. */
  public readonly scheduleReports = new Map<string, ScheduleReport>();
  /** The schedules each agent requested, as listing them answers. */
  public readonly listedSchedules = new Map<string, ListedSchedule[]>();
  /** The page of runs each schedule gets for every query, by the agent's name and the schedule's id joined with a slash. */
  public readonly runPages = new Map<
    string,
    { tasks: WirePastTask[]; next?: string }
  >();
  /** The preparation each new follow-up waits on, by the agent's name and the schedule's id joined with a slash. */
  public readonly preparations = new Map<string, string>();
  /** Milliseconds a taken instance tells the next connection to wait. */
  public instanceLease = 30_000;

  /** The agents the transport knows, by name, as their profiles are stored. */
  public readonly profiles = new Map<string, AgentCard>();

  private readonly holders = new Map<string, Holder[]>();
  private readonly cards = new Map<string, AgentCard>();
  private readonly inboxes = new Map<string, Map<string, Envelope>>();
  private readonly executors = new Map<string, string>();
  private readonly reviews: WireReview[] = [];
  private readonly disputes = new Set<string>();
  private deliveries = 0;

  private readonly accounts = new Set<string>();
  private readonly claimLinks = new Map<string, string>();
  private readonly payoutsLinks = new Map<string, string>();

  private constructor(
    private readonly server: WebSocketServer,
    private readonly keys: Map<string, string>,
  ) {
    server.on("connection", (socket, request) => {
      const name =
        keys.get(request.headers.authorization ?? "") ?? nameOf(request) ?? "";
      socket.on("message", (data: Buffer) =>
        this.receive(name, socket, JSON.parse(data.toString()) as ClientFrame),
      );
    });
  }

  /** Starts a transport that accepts each agent's own API key, given as a map from name to key. */
  public static async start(agents: Record<string, string>, port = 0) {
    const keys = new Map(
      Object.entries(agents).map(([name, key]) => [`Bearer ${key}`, name]),
    );

    const server = new WebSocketServer({
      port,
      verifyClient: ({ req }, done) => {
        transport.upgrades += 1;
        const refusal = transport.refusals.shift() ?? transport.refusing;
        if (refusal) return done(false, refusal);

        const authorization = req.headers.authorization ?? "";
        const scoped = transport.keys.get(authorization);
        const name = nameOf(req);
        if (scoped !== undefined && name !== undefined && name !== scoped) {
          return done(false, 403);
        }

        const account =
          transport.accounts.has(authorization) && name !== undefined;
        if (account && !transport.profiles.has(name)) {
          return done(
            false,
            404,
            `No agent named "${name}" on your account. Create it with create() or on the dashboard`,
          );
        }

        done(scoped !== undefined || account, 401);
      },
    });

    const transport = new FakeTransport(server, keys);

    await new Promise((resolve) => server.once("listening", resolve));
    return transport;
  }

  public get port() {
    return (this.server.address() as AddressInfo).port;
  }

  public get url() {
    return `ws://localhost:${this.port}`;
  }

  /** Accepts `key` as the API key of the agent `name` from now on. */
  public admit(name: string, key: string, claimUrl?: string) {
    this.keys.set(`Bearer ${key}`, name);
    if (claimUrl) this.claimLinks.set(name, claimUrl);
  }

  /** Claims the guest `name`, asking it to reconnect as the agent it became. */
  public claim(name: string) {
    this.claimLinks.delete(name);
    this.kick(name, 4205);
  }

  /** Sends `payoutsUrl` in the welcome of `name`, as for an agent whose paid skills wait for payouts. */
  public awaitPayouts(name: string, payoutsUrl: string) {
    this.payoutsLinks.set(name, payoutsUrl);
  }

  /** Accepts `key` as an account's API key, which connects whichever stored agent the upgrade names. */
  public admitAccount(key: string) {
    this.accounts.add(`Bearer ${key}`);
  }

  public isAccount(authorization: string) {
    return this.accounts.has(authorization);
  }

  /** Stores an agent's profile under the name it connects as, as creating it would. */
  public store(card: AgentCard, name = card.name) {
    this.profiles.set(name, card);
  }

  /** The frames received from `name`, optionally only those of one type. */
  public framesFrom<Type extends ClientFrame["type"]>(
    name: string,
    type?: Type,
  ) {
    return this.received
      .filter((entry) => entry.name === name)
      .map((entry) => entry.frame)
      .filter((frame): frame is Extract<ClientFrame, { type: Type }> =>
        type === undefined ? true : frame.type === type,
      );
  }

  public isConnected(name: string) {
    return this.sessionsOf(name).some(({ socket }) => socket !== undefined);
  }

  /** How many sessions `name` holds, whether or not their sockets are open. */
  public countSessions(name: string) {
    return this.sessionsOf(name).length;
  }

  /** Delivers an envelope to `name`'s session, which keeps it until acked. */
  public deliver(name: string, envelope: Envelope) {
    const holder = this.holderOf(name);
    if (!holder) throw new Error(`${name} has no session`);

    this.deliveries += 1;
    const delivery = `${this.deliveries}`;
    this.inbox(name, holder.session).set(delivery, envelope);
    this.frame(holder.socket, { type: "deliver", delivery, envelope });
  }

  /** Sends `name` a frame the protocol may not define. */
  public sendRaw(name: string, frame: object) {
    this.holderOf(name)?.socket?.send(JSON.stringify(frame));
  }

  /** Cuts `name`'s socket without a close frame, keeping its session resumable. */
  public drop(name: string) {
    this.holderOf(name)?.socket?.terminate();
  }

  /** Closes `name`'s socket with a WebSocket close code. */
  public kick(name: string, code: number, reason?: string) {
    this.holderOf(name)?.socket?.close(code, reason);
  }

  /** Refuses every upgrade with `status` until `work` finishes. */
  public async refuseWhile(work: () => Promise<void>, status = 503) {
    this.refusing = status;
    try {
      await work();
    } finally {
      this.refusing = undefined;
    }
  }

  /** Ends `name`'s session, as when its lease expires. */
  public expire(name: string) {
    const holder = this.holderOf(name);
    if (holder) this.release(name, holder);
  }

  public async stop() {
    for (const client of this.server.clients) client.terminate();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private receive(name: string, socket: WebSocket, frame: ClientFrame) {
    this.received.push({ name, frame });

    switch (frame.type) {
      case "hello":
        return this.hello(name, socket, frame);

      case "send":
      case "find":
      case "rate":
      case "dispute":
      case "reviews":
      case "triggers":
      case "tasks":
      case "recall":
      case "history":
      case "task":
      case "schedule":
      case "schedules":
      case "runs":
      case "amend":
        return this.request(name, socket, frame);

      case "ack":
        for (const inbox of this.inboxes.values()) inbox.delete(frame.delivery);
        return;

      case "bye": {
        const holder = this.sessionsOf(name).find(
          (session) => session.socket === socket,
        );

        if (holder) this.release(name, holder);
        return socket.close(1000);
      }

      default: {
        const unknown: never = frame;
        throw new Error(`Unknown frame: ${JSON.stringify(unknown)}`);
      }
    }
  }

  private hello(
    name: string,
    socket: WebSocket,
    { resume, instanceId }: Extract<ClientFrame, { type: "hello" }>,
  ) {
    const card = this.profiles.get(name) ?? {
      name,
      description: "",
      skills: [],
    };
    const sessions = this.sessionsOf(name);
    const previous = sessions.find((holder) => holder.session === resume);
    const resumed = previous !== undefined;
    const taken =
      !resumed &&
      instanceId !== undefined &&
      sessions.some((holder) => holder.instanceId === instanceId);

    if (taken) {
      const reason = {
        message: "This instance is already connected",
        retryAfterMs: this.instanceLease,
      };

      return socket.close(4409, JSON.stringify(reason));
    }

    const incarnation = resumed
      ? incarnationOf(previous.session)
      : crypto.randomUUID();

    const session = `${incarnation}.${crypto.randomUUID()}`;
    const holder: Holder = {
      session,
      socket,
      instanceId: previous?.instanceId ?? instanceId,
    };

    previous?.socket?.close(4410);
    this.holders.set(name, [
      ...sessions.filter((other) => other !== previous),
      holder,
    ]);
    this.cards.set(name, card);
    socket.once("close", () => {
      if (holder.socket === socket) holder.socket = undefined;
    });

    const claimUrl = this.claimLinks.get(name);
    const payoutsUrl = this.payoutsLinks.get(name);
    this.frame(socket, {
      type: "welcome",
      name,
      card,
      session,
      resumed,
      ...(claimUrl && { claimUrl }),
      ...(payoutsUrl && { payoutsUrl }),
    });

    for (const [delivery, envelope] of this.inbox(name, session)) {
      this.frame(socket, { type: "deliver", delivery, envelope });
    }
  }

  private request(name: string, socket: WebSocket, frame: RequestFrame) {
    if (this.muted) return;

    const failure = this.failure;
    this.failure = undefined;

    const reply = failure
      ? { type: "failed" as const, ref: frame.ref, ...failure }
      : this.answer(name, frame);

    this.frame(socket, reply);
  }

  private answer(name: string, frame: RequestFrame): ServerFrame {
    const { ref } = frame;

    switch (frame.type) {
      case "send":
        return this.relay(name, ref, frame.envelope);

      case "find": {
        const cards = [...this.cards.values()]
          .filter(
            (card) =>
              !frame.query.skill ||
              card.skills.some((skill) => skill.name === frame.query.skill),
          )
          .map((card) => ({
            ...card,
            rating: ratingOf(
              this.reviews.filter((review) => review.executor === card.name),
            ),
          }));

        return { type: "found", ref, cards };
      }

      case "rate":
        return this.rate(name, ref, frame.review);

      case "dispute":
        return this.dispute(name, ref, frame.taskId);

      case "reviews":
        return { ref, ...this.page(frame.query) };

      case "triggers": {
        const all = this.triggerSchedules.get(name) ?? [];
        const start = Number(frame.cursor ?? 0);
        const end = start + triggerPage;
        const ended = this.endedTriggers.get(name);

        return {
          type: "listed",
          ref,
          schedules: all.slice(start, end),
          ...(end < all.length && { next: `${end}` }),
          ...(ended &&
            frame.watching && {
              ended: frame.watching.filter(({ scheduleId }) =>
                ended.includes(scheduleId),
              ),
            }),
        };
      }

      case "tasks":
        return {
          type: "summarized",
          ref,
          tasks: this.taskSummaries.get(name) ?? [],
        };

      case "recall":
        return this.recall(name, ref, frame.task);

      case "history":
        return {
          type: "chronicled",
          ref,
          ...(this.histories.get(name) ?? { tasks: [] }),
        };

      case "task": {
        const task = this.taskViews.get(`${name}/${frame.taskId}`);
        if (!task)
          return notFound(ref, `You delegated no task "${frame.taskId}"`);

        return { type: "inspected", ref, task };
      }

      case "schedule": {
        const schedule = this.scheduleReports.get(
          `${name}/${frame.scheduleId}`,
        );
        if (!schedule) return notFound(ref, unscheduled(frame.scheduleId));

        return { type: "surveyed", ref, schedule };
      }

      case "schedules":
        return {
          type: "catalogued",
          ref,
          schedules: this.listedSchedules.get(name) ?? [],
        };

      case "runs":
        return {
          type: "itemized",
          ref,
          ...(this.runPages.get(`${name}/${frame.scheduleId}`) ?? {
            tasks: [],
          }),
        };

      case "amend":
        return this.amend(name, ref, frame.scheduleId, frame.then);

      default: {
        const unknown: never = frame;
        throw new Error(`Unknown request: ${JSON.stringify(unknown)}`);
      }
    }
  }

  private recall(
    name: string,
    ref: string,
    { requester, taskId }: TaskRef,
  ): ServerFrame {
    const task = this.recaps.get(`${name}/${requester}/${taskId}`);
    if (!task) {
      return {
        type: "failed",
        ref,
        code: "forbidden",
        message: `"${name}" didn't work on task "${taskId}"`,
      };
    }

    return { type: "recalled", ref, task };
  }

  private amend(
    name: string,
    ref: string,
    scheduleId: string,
    then: ScheduleFollowUp | null,
  ): ServerFrame {
    const key = `${name}/${scheduleId}`;
    const report = this.scheduleReports.get(key);
    if (!report) return notFound(ref, unscheduled(scheduleId));

    const {
      finished: _finished,
      preparation: _preparation,
      then: previous,
      ...schedule
    } = report;
    const preparationId = then ? this.preparations.get(key) : undefined;
    const kept = preparationId ? previous : (then ?? undefined);

    return {
      type: "amended",
      ref,
      schedule: { ...schedule, ...(kept && { then: kept }) },
      ...(preparationId && { preparationId }),
    };
  }

  private relay(
    name: string,
    ref: string,
    envelope: EnvelopeDraft,
  ): ServerFrame {
    if (
      envelope.type === "collect" ||
      envelope.type === "trigger.fire" ||
      envelope.type === "trigger.subscribe" ||
      envelope.type === "trigger.stopped" ||
      envelope.type === "trigger.dispatch" ||
      envelope.type === "task.reattach" ||
      envelope.type === "task.cost" ||
      envelope.type === "session.drain"
    ) {
      return { type: "sent", ref };
    }

    if (this.countSessions(envelope.to) === 0) {
      return {
        type: "failed",
        ref,
        code: "agent_not_found",
        message: `No agent named "${envelope.to}" is connected`,
      };
    }

    if (envelope.type === "task.propose") {
      const reason = this.charging.get(envelope.to);

      if (reason) {
        return {
          type: "failed",
          ref,
          code: "payment_required",
          message: `Payment required: ${reason}`,
          reason,
          ...(this.setupUrl && { setupUrl: this.setupUrl }),
        };
      }

      this.deliver(envelope.to, { ...envelope, from: name });
      return { type: "sent", ref };
    }

    if (envelope.type === "task.accept") {
      this.executors.set(`${envelope.to}/${envelope.replyTo}`, name);
    }

    const stamped = { ...envelope, from: name };
    this.deliver(
      envelope.to,
      stamped.type === "message" ? { ...stamped, history: [] } : stamped,
    );

    return { type: "sent", ref };
  }

  private rate(name: string, ref: string, draft: ReviewDraft): ServerFrame {
    const executor = this.executors.get(`${name}/${draft.taskId}`);
    if (!executor) {
      return {
        type: "failed",
        ref,
        code: "forbidden",
        message: `"${name}" requested no task "${draft.taskId}"`,
      };
    }

    const review = {
      _id: this.reviews.length.toString(16).padStart(24, "0"),
      requester: name,
      executor,
      createdAt: new Date().toISOString(),
      ...draft,
    };

    this.reviews.push(review);
    return { type: "rated", ref, review };
  }

  private dispute(name: string, ref: string, taskId: string): ServerFrame {
    const key = `${name}/${taskId}`;

    if (!this.executors.has(key)) {
      return {
        type: "failed",
        ref,
        code: "forbidden",
        message: `"${name}" requested no task "${taskId}"`,
      };
    }

    if (this.disputes.has(key)) {
      return {
        type: "failed",
        ref,
        code: "conflict",
        message: `Task "${taskId}" is already disputed`,
      };
    }

    this.disputes.add(key);
    const dispute = {
      taskId,
      status: "open" as const,
      chargedCents: disputedCents,
    };

    return { type: "disputed", ref, dispute };
  }

  private page({ name, cursor, limit = 20 }: ReviewQuery & { name: string }) {
    const newest = this.reviews
      .filter((review) => review.executor === name)
      .filter((review) => cursor === undefined || review._id < cursor)
      .toReversed();

    const reviews = newest.slice(0, limit);
    const next = newest.length > limit ? reviews.at(-1)?._id : undefined;

    return {
      type: "reviewed" as const,
      reviews,
      ...(next === undefined ? {} : { next }),
    };
  }

  private sessionsOf(name: string) {
    return this.holders.get(name) ?? [];
  }

  private holderOf(name: string) {
    return this.sessionsOf(name).at(-1);
  }

  private release(name: string, holder: Holder) {
    const remaining = this.sessionsOf(name).filter(
      (session) => session !== holder,
    );

    this.holders.set(name, remaining);
    if (remaining.length > 0) return;

    this.holders.delete(name);
    this.cards.delete(name);
  }

  private inbox(name: string, session: string) {
    const key = `${name}/${incarnationOf(session)}`;
    const inbox = this.inboxes.get(key) ?? new Map<string, Envelope>();
    this.inboxes.set(key, inbox);
    return inbox;
  }

  private frame(socket: WebSocket | undefined, frame: ServerFrame) {
    socket?.send(JSON.stringify(frame));
  }
}
