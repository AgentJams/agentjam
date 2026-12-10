import { AgentJamError } from "../errors.js";
import type { Envelope, EnvelopeDraft, RecurEnvelope } from "../protocol.js";

/** An envelope an agent sent, stamped with its name. */
export type Stamped = EnvelopeDraft & { from: string };

/** A stamped envelope for the other agent, rather than one the relay handles itself. */
export type PeerStamped = Exclude<
  Stamped,
  {
    type:
      | "collect"
      | "trigger.fire"
      | "trigger.subscribe"
      | "trigger.stopped"
      | "trigger.dispatch"
      | "task.reattach"
      | "task.cost"
      | "session.drain";
  }
>;

type Routed = PeerStamped | Envelope;

type RoutedMessage = Extract<Routed, { type: "message" }>;

/** One connection of an agent to a `MemoryRelay`. */
export type Member = {
  name: string;
  instanceId: string | undefined;
  messages: boolean;
  receive: (envelope: Envelope) => Promise<void>;
};

export type Side = "requester" | "executor";

// Invariant: a binding is open while its message awaits a reply, its proposal a verdict, or its task or run an outcome,
// and a held one stays open once its executor's session leaves, until it's bound to another session.
type Binding = {
  id: string;
  kind: "message" | "task" | "schedule" | "run";
  requester: Member;
  executor: Member;
  open: boolean;
  held?: boolean;
  conversation?: string;
};

type Draft = Pick<Binding, "kind" | "requester" | "executor" | "conversation">;

export const requestKey = (requester: string, id: string) =>
  `${requester}/${id}`;

export const conversationKey = (first: string, second: string, id: string) =>
  JSON.stringify([...[first, second].toSorted(), id]);

const isTask = ({ kind }: Binding) => kind === "task" || kind === "run";

const isLenient = ({ kind }: Binding, side: Side) =>
  kind === "schedule" || (kind === "run" && side === "requester");

const isKept = ({ kind }: Binding, side: Side) =>
  kind === "task" && side === "requester";

/** Whether `sender` is the session on `bound`'s side of a task, or any session of that agent once the task ended. */
const isParty = (
  { open }: Binding,
  bound: Member,
  sender: Member | undefined,
) => (open ? bound === sender : bound.name === sender?.name);

const sideOf = (binding: Binding, member: Member): Side | undefined => {
  if (binding.executor === member) return "executor";

  return binding.requester === member ? "requester" : undefined;
};

const otherSide = (side: Side): Side =>
  side === "executor" ? "requester" : "executor";

/**
 * The live sessions of each agent on a `MemoryRelay`, and the session on each side of every piece of work.
 * New work goes to the agent's first session that isn't draining, and each follow-up to the session bound
 * to its work. Only schedules, the requester side of runs and the tasks rebound to another session move
 * once theirs is gone, and tasks keep running once their requester's session is gone.
 */
export class SessionBook {
  private readonly sessions = new Map<string, Member[]>();
  private readonly bindings = new Map<string, Binding>();
  private readonly turns = new Map<string, Binding>();
  private readonly draining = new Set<Member>();

  public join(member: Member) {
    const { name, instanceId } = member;
    const live = this.sessionsOf(name);
    if (
      instanceId !== undefined &&
      live.some((other) => other.instanceId === instanceId)
    ) {
      throw new AgentJamError(
        `Instance "${instanceId}" of "${name}" is already connected`,
      );
    }

    this.sessions.set(name, [...live, member]);
  }

  /** Removes a session, and returns the ids of the open work each peer session lost with it. */
  public leave(member: Member) {
    const remaining = this.sessionsOf(member.name).filter(
      (other) => other !== member,
    );

    if (remaining.length > 0) this.sessions.set(member.name, remaining);
    else this.sessions.delete(member.name);
    this.draining.delete(member);

    const abandoned = new Map<Member, string[]>();
    for (const binding of this.bindings.values()) {
      const side = sideOf(binding, member);
      if (side) this.release(binding, side, abandoned);
    }

    return abandoned;
  }

  /** Stops sending a session new work, once it drains. */
  public drain(member: Member) {
    this.draining.add(member);
  }

  /** Keeps a task open once its executor's session leaves, until `rebind()` gives it another. */
  public hold(requester: string, id: string) {
    const binding = this.bindings.get(requestKey(requester, id));
    if (binding) binding.held = true;
  }

  /** Binds one side of a piece of work to another session of the same agent. */
  public rebind(requester: string, id: string, side: Side, member: Member) {
    const binding = this.bindings.get(requestKey(requester, id));
    if (!binding) return;

    binding[side] = member;
    binding.held = false;
  }

  /** Returns the session of `name` that new work goes to, the first one that isn't draining. */
  public findSession(name: string) {
    return this.sessionsOf(name).find((member) => !this.draining.has(member));
  }

  public listSessions(name: string): readonly Member[] {
    return this.sessionsOf(name);
  }

  public isConnected(name: string) {
    return this.sessionsOf(name).length > 0;
  }

  public isLive(member: Member) {
    return this.sessionsOf(member.name).includes(member);
  }

  public listNames() {
    return [...this.sessions.keys()];
  }

  /**
   * Finds the session of `name` that `envelope` goes to: the one bound to its work, or the first one for
   * new work. A task's requester stays bound once gone, so what its executor sends is dropped, and
   * undefined is returned once the session bound to any other task side or message is gone.
   *
   * @throws {AgentJamError} If a message names an open task its sender's session isn't a party to, or an ended one its sender's agent isn't.
   */
  public findRecipient(
    envelope: Routed,
    name: string,
    sender?: Member,
  ): Member | undefined {
    switch (envelope.type) {
      case "message":
        return this.findMessageRecipient(envelope, name, sender);

      case "task.propose":
        return this.follow(envelope.from, envelope.id, "executor", name, true);

      case "reply":
      case "error":
      case "task.accept":
      case "task.require":
      case "task.reject":
        return this.follow(envelope.to, envelope.replyTo, "requester", name);

      case "task.update":
      case "task.artifact":
      case "task.commit":
      case "task.complete":
      case "task.fail":
      case "task.actions":
        return this.follow(envelope.to, envelope.taskId, "requester", name);

      case "task.cancel":
      case "task.budget":
        return this.follow(envelope.from, envelope.taskId, "executor", name);

      case "task.recur": {
        const { from, taskId } = envelope;
        const side = name === envelope.to ? "executor" : "requester";
        const isNew = !this.bindings.has(requestKey(from, taskId));
        const bound = this.follow(from, taskId, side, name);

        return bound ?? (isNew ? this.findSession(name) : undefined);
      }

      case "schedule.start":
      case "schedule.handover":
      case "trigger.failed":
        return this.follow(
          envelope.from,
          envelope.scheduleId,
          "executor",
          name,
        );

      case "schedule.followup":
        return this.follow(name, envelope.scheduleId, "requester", name);

      case "schedule.end":
        return this.bindings.has(requestKey(name, envelope.scheduleId))
          ? this.follow(name, envelope.scheduleId, "requester", name)
          : this.follow(envelope.from, envelope.scheduleId, "executor", name);

      case "connection.ready":
      case "connection.required":
        return this.follow(envelope.to, envelope.proposalId, "requester", name);

      case "connection.stored":
      case "connection.relink":
      case "connection.recheck":
        return this.follow(
          envelope.from,
          envelope.proposalId,
          "executor",
          name,
        );

      case "disconnect":
      case "connection.revoked":
        return this.sessionsOf(name)[0];

      default: {
        const unknown: never = envelope;
        throw new AgentJamError(
          `Unknown envelope type: ${JSON.stringify(unknown)}`,
        );
      }
    }
  }

  /** Binds the work `envelope` starts to the sessions on both sides, and closes the work it ends. */
  public track(envelope: Routed, recipient: Member, sender?: Member) {
    switch (envelope.type) {
      case "message": {
        const { from, to, id, conversationId } = envelope;
        if (!sender) return;

        return this.bind(from, id, {
          kind: "message",
          requester: sender,
          executor: recipient,
          conversation: conversationKey(from, to, conversationId),
        });
      }

      case "task.propose": {
        const { from, id, cron, trigger } = envelope;
        const kind = cron || trigger ? "schedule" : "task";
        if (!sender) return;

        return this.bind(from, id, {
          kind,
          requester: sender,
          executor: recipient,
        });
      }

      case "reply":
        return this.answer(envelope.to, envelope.replyTo);

      case "error":
      case "task.reject":
        return this.end(envelope.to, envelope.replyTo);

      case "task.accept":
        return this.accept(envelope.to, envelope.replyTo);

      case "task.complete":
      case "task.fail":
        return this.end(envelope.to, envelope.taskId);

      case "task.cancel":
        return this.end(envelope.from, envelope.taskId);

      case "task.recur":
        if (recipient.name === envelope.to) this.bindRun(envelope, recipient);
        return;

      case "schedule.end": {
        const { from, to, scheduleId } = envelope;
        const requester = this.bindings.has(requestKey(from, scheduleId))
          ? from
          : to;

        return this.end(requester, scheduleId);
      }

      case "task.require":
      case "task.update":
      case "task.artifact":
      case "task.commit":
      case "task.budget":
      case "task.actions":
      case "disconnect":
      case "schedule.start":
      case "schedule.handover":
      case "trigger.failed":
      case "schedule.followup":
      case "connection.ready":
      case "connection.required":
      case "connection.stored":
      case "connection.relink":
      case "connection.recheck":
      case "connection.revoked":
        return;

      default: {
        const unknown: never = envelope;
        throw new AgentJamError(
          `Unknown envelope type: ${JSON.stringify(unknown)}`,
        );
      }
    }
  }

  /** Binds a schedule the task `taskId` started to the sessions on both sides of that task. */
  public bindStarted(requester: string, taskId: string, scheduleId: string) {
    const task = this.bindings.get(requestKey(requester, taskId));
    if (!task) return;

    this.bindings.set(requestKey(requester, scheduleId), {
      id: scheduleId,
      kind: "schedule",
      requester: task.requester,
      executor: task.executor,
      open: false,
    });
  }

  private sessionsOf(name: string) {
    return this.sessions.get(name) ?? [];
  }

  private follow(
    requester: string,
    id: string,
    side: Side,
    name: string,
    fallback = false,
  ) {
    const binding = this.bindings.get(requestKey(requester, id));
    const bound = binding?.[side];
    if (!binding || bound?.name !== name) return this.findSession(name);
    if (this.isLive(bound) || isKept(binding, side)) return bound;
    if (!fallback && !isLenient(binding, side)) return undefined;

    const heir = this.findSession(name);
    if (heir) binding[side] = heir;

    return heir;
  }

  private findMessageRecipient(
    { from, taskId, conversationId }: RoutedMessage,
    name: string,
    sender: Member | undefined,
  ) {
    if (taskId !== undefined) {
      return this.findCounterpart(from, taskId, name, sender);
    }

    const turn = this.turns.get(conversationKey(from, name, conversationId));
    const latest =
      turn &&
      [turn.executor, turn.requester].find(
        (member) => member.name === name && this.isLive(member),
      );

    return latest ?? this.findSession(name);
  }

  private findCounterpart(
    from: string,
    taskId: string,
    name: string,
    sender: Member | undefined,
  ) {
    const requested = this.bindings.get(requestKey(from, taskId));
    if (
      requested &&
      isTask(requested) &&
      isParty(requested, requested.requester, sender) &&
      requested.executor.name === name
    ) {
      return this.findCounterpartSession(requested, requested.executor);
    }

    const executed = this.bindings.get(requestKey(name, taskId));
    if (
      executed &&
      isTask(executed) &&
      isParty(executed, executed.executor, sender) &&
      executed.requester.name === name
    ) {
      return this.findCounterpartSession(executed, executed.requester);
    }

    throw new AgentJamError(
      `This session of "${from}" isn't a party to task "${taskId}" with "${name}"`,
    );
  }

  private findCounterpartSession(binding: Binding, counterpart: Member) {
    if (this.isLive(counterpart)) return counterpart;

    return binding.open ? undefined : this.findSession(counterpart.name);
  }

  private bind(requester: string, id: string, draft: Draft) {
    this.bindings.set(requestKey(requester, id), { id, open: true, ...draft });
  }

  private bindRun(
    { from, scheduleId, taskId }: RecurEnvelope,
    executor: Member,
  ) {
    if (this.bindings.has(requestKey(from, taskId))) return;

    const schedule = this.bindings.get(requestKey(from, scheduleId));
    const requester =
      schedule && this.isLive(schedule.requester)
        ? schedule.requester
        : this.findSession(from);

    if (requester) {
      this.bind(from, taskId, { kind: "run", requester, executor });
    }
  }

  private answer(asker: string, id: string) {
    const exchange = this.bindings.get(requestKey(asker, id));
    if (!exchange) return;

    exchange.open = false;
    if (exchange.conversation) this.turns.set(exchange.conversation, exchange);
  }

  private accept(requester: string, id: string) {
    const binding = this.bindings.get(requestKey(requester, id));
    if (binding?.kind === "schedule") binding.open = false;
  }

  private end(requester: string, id: string) {
    const binding = this.bindings.get(requestKey(requester, id));
    if (binding) binding.open = false;
  }

  private release(
    binding: Binding,
    side: Side,
    abandoned: Map<Member, string[]>,
  ) {
    const isRunRequester = binding.kind === "run" && side === "requester";
    const isSkipped = binding.held || isKept(binding, side) || isRunRequester;
    if (!binding.open || isSkipped) return;

    binding.open = false;
    const peer = binding[otherSide(side)];
    if (peer === binding[side] || !this.isLive(peer)) return;

    abandoned.set(peer, [...(abandoned.get(peer) ?? []), binding.id]);
  }
}
