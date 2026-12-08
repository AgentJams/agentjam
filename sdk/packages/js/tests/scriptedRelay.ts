import type {
  Connection,
  Envelope,
  EnvelopeDraft,
  SessionEvents,
  SessionOptions,
  TaskEndCode,
  TaskRecapRef,
} from "../src/index.js";
import { MemoryRelay } from "../src/index.js";
import { RemoteCredentials } from "../src/relay/credentials.js";
import type { RevocationNotice } from "../src/relay/grantBook.js";
import { constructSubscriptionId } from "../src/subscriptions.js";
import type { FakeGateway } from "./gateway.js";

type Sent = EnvelopeDraft & { from: string };

type ProposalDraft = Extract<Sent, { type: "task.propose" }>;

type ScheduleEndCode = NonNullable<
  Extract<Envelope, { type: "schedule.end" }>["code"]
>;

type Refusal = { type: EnvelopeDraft["type"]; error: Error };

type Session = { name: string; receive: (envelope: Envelope) => Promise<void> };

/** A task by its requester, id and executor. */
export type TaskParties = {
  requester: string;
  taskId: string;
  executor: string;
};

/** A schedule by its requester, executor and id. */
export type ScheduleRef = {
  requester: string;
  executor: string;
  scheduleId: string;
};

/** A human's request for a fresh link to connect `provider` again for a schedule paused on it. */
export type RelinkRequest = {
  requester: string;
  scheduleId: string;
  principal: string;
  provider: string;
};

const keyOf = (requester: string, id: string) => `${requester}/${id}`;

/**
 * A `MemoryRelay` whose tests script what the network does beyond routing: the requests it refuses, the recaps
 * and history it keeps, and the envelopes it sends on its own account. Every envelope agents send is kept in `sent`.
 */
export class ScriptedRelay extends MemoryRelay {
  public readonly sent: Sent[] = [];
  /** Answers `recall()` on every connection, which has none until it's set. */
  public recall: Connection["recall"];
  /** Answers `history()` on every connection, which has none until it's set. */
  public history: Connection["history"];
  /** Holds the OAuth grants of every connection's agent, which none has until it's set. */
  public grantVault:
    (Pick<FakeGateway, "url" | "proxyUrl"> & { apiKey: string }) | undefined;
  private readonly connected: Session[] = [];
  private readonly proposals = new Map<string, ProposalDraft>();
  private readonly refusals: Refusal[] = [];
  private readonly requestRefusals: Error[] = [];
  private readonly recaps: TaskRecapRef[] = [];
  private isWithholdingStart = false;

  /** Refuses the next envelope of `type` any agent sends, throwing `error` from its send. */
  public refuseNext(type: EnvelopeDraft["type"], error: Error) {
    this.refusals.push({ type, error });
  }

  /** Refuses the next request any task sends through a secret connection, throwing `error`. */
  public refuseNextRequest(error: Error) {
    this.requestRefusals.push(error);
  }

  /** Keeps the executor from hearing that the next schedule the relay starts, such as a subscription, started. */
  public withholdNextStart() {
    this.isWithholdingStart = true;
  }

  /** Tells the executor that the network couldn't start the subscription that the completed task `taskId` started. */
  public refuseSubscription({ requester, taskId, executor }: TaskParties) {
    const scheduleId = constructSubscriptionId(taskId);
    this.deliverTo(
      {
        type: "schedule.end",
        id: `${scheduleId}:end`,
        from: requester,
        to: executor,
        scheduleId,
        reason: "The network couldn't start the subscription",
        code: "subscription_refused",
      },
      executor,
    );
  }

  /** Attaches `recap` to the next proposal that follows up on a task, or the next message about one. */
  public recapNext(recap: TaskRecapRef) {
    this.recaps.push(recap);
  }

  /** Ends a task on the relay's own account, failing it for its requester and canceling it for its executor. */
  public endTask(
    { requester, taskId, executor }: TaskParties,
    code: TaskEndCode,
    error: string,
  ) {
    const routing = { id: crypto.randomUUID(), taskId, code };
    this.deliverTo(
      { ...routing, type: "task.fail", from: executor, to: requester, error },
      requester,
    );
    this.deliverTo(
      {
        ...routing,
        type: "task.cancel",
        from: requester,
        to: executor,
        reason: error,
      },
      executor,
    );
  }

  /** Ends a schedule on the relay's own account, telling both its parties. */
  public endSchedule(
    { requester, executor, scheduleId }: ScheduleRef,
    code: ScheduleEndCode,
    reason: string,
  ) {
    const ending = { type: "schedule.end", scheduleId, code, reason } as const;
    this.deliverTo(
      { ...ending, id: crypto.randomUUID(), from: executor, to: requester },
      requester,
    );
    this.deliverTo(
      { ...ending, id: crypto.randomUUID(), from: requester, to: executor },
      executor,
    );
  }

  /**
   * Starts a trigger schedule's watch on the executor's live session at index `to`, telling the one at `from`, when
   * set, that it was handed over.
   */
  public handOverWatch(
    requester: string,
    scheduleId: string,
    { from, to }: { from?: number; to: number },
  ) {
    const proposal = this.proposals.get(keyOf(requester, scheduleId));
    if (!proposal?.trigger || !proposal.skill) {
      throw new Error(`No trigger schedule "${scheduleId}" from ${requester}`);
    }

    const { to: executor, text, skill, trigger, input } = proposal;
    const routing = { from: requester, to: executor, scheduleId };
    if (from !== undefined) {
      this.push(this.sessionOf(executor, from), {
        ...routing,
        type: "schedule.handover",
        id: crypto.randomUUID(),
      });
    }

    this.push(this.sessionOf(executor, to), {
      ...routing,
      type: "schedule.start",
      id: crypto.randomUUID(),
      principal: `guest:${requester}`,
      text,
      skill,
      trigger: trigger.name,
      config: trigger.config,
      ...(input && { input }),
    });
  }

  /** Tells every live session of `agent` that the vault revoked a grant its tasks and schedules held. */
  public noticeRevocation(agent: string, notice: RevocationNotice) {
    for (const session of this.connected.filter(({ name }) => name === agent)) {
      this.push(session, {
        ...notice,
        type: "connection.revoked",
        id: crypto.randomUUID(),
        from: agent,
        to: agent,
      });
    }
  }

  /** Tells `executor` that the human behind `requester` asked for a fresh link to connect `provider` again for a paused schedule. */
  public noticeRelink(
    executor: string,
    { requester, scheduleId, principal, provider }: RelinkRequest,
  ) {
    this.deliverTo(
      {
        type: "connection.relink",
        id: crypto.randomUUID(),
        from: requester,
        to: executor,
        proposalId: scheduleId,
        principal,
        provider,
      },
      executor,
    );
  }

  protected override deliverTo(envelope: Envelope, name: string) {
    if (envelope.type === "schedule.start" && this.isWithholdingStart) {
      this.isWithholdingStart = false;
      return undefined;
    }

    return super.deliverTo(envelope, name);
  }

  public override async connect(
    name: string,
    receive: (envelope: Envelope) => Promise<void>,
    events?: SessionEvents,
    options?: SessionOptions,
  ): Promise<Connection> {
    const connection = await super.connect(name, receive, events, options);
    const session = { name, receive };
    this.connected.push(session);

    return {
      ...connection,
      send: async (draft) => this.send(connection, draft),
      recall: async (task) => this.answer(this.recall, "recall")(task),
      history: async (anchor, query) =>
        this.answer(this.history, "history")(anchor, query),
      credentials: {
        ...connection.credentials!,
        fetch: async (...request) => {
          const refusal = this.requestRefusals.shift();
          if (refusal) throw refusal;

          return connection.credentials!.fetch(...request);
        },
        ...(this.grantVault && {
          oauth: new RemoteCredentials({
            apiUrl: this.grantVault.url,
            proxyUrl: this.grantVault.proxyUrl,
            apiKey: this.grantVault.apiKey,
            name,
          }).oauth,
        }),
      },
      close: async () => {
        this.connected.splice(this.connected.indexOf(session), 1);
        await connection.close();
      },
    };
  }

  private async send(connection: Connection, draft: EnvelopeDraft) {
    const sent: Sent = { ...draft, from: connection.name };
    this.sent.push(sent);
    if (sent.type === "task.propose") {
      this.proposals.set(keyOf(sent.from, sent.id), sent);
    }

    const refused = this.refusals.findIndex(({ type }) => type === draft.type);
    if (refused !== -1) throw this.refusals.splice(refused, 1)[0]!.error;

    await connection.send(this.recap(draft));
  }

  protected override recapFollowed(
    proposal: Parameters<MemoryRelay["recapFollowed"]>[0],
  ) {
    if (proposal.follows === undefined) return undefined;

    return this.recaps.shift() ?? super.recapFollowed(proposal);
  }

  private recap(draft: EnvelopeDraft): EnvelopeDraft {
    const recap =
      draft.type === "message" && draft.taskId && this.recaps.shift();
    if (!recap) return draft;

    const recapped = { ...draft, task: recap };

    return recapped;
  }

  private answer<Method>(method: Method | undefined, name: string): Method {
    if (!method) throw new Error(`No ${name} was scripted for this relay`);

    return method;
  }

  private sessionOf(name: string, index: number) {
    const session = this.connected.filter((live) => live.name === name)[index];
    if (!session) throw new Error(`${name} has no live session ${index}`);

    return session;
  }

  private push(session: Session, envelope: Envelope) {
    const wire = JSON.stringify(envelope);
    queueMicrotask(() => void session.receive(JSON.parse(wire) as Envelope));
  }
}
