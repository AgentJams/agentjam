import { computeNextRun } from "../cron.js";
import { AgentJamError } from "../errors.js";
import type {
  AttachmentRef,
  Envelope,
  EnvelopeDraft,
  RecurEnvelope,
  ScheduleEndEnvelope,
} from "../protocol.js";
import type {
  Cron,
  JsonObject,
  TriggerChoice,
  TriggerEvent,
} from "../types.js";

type Stamped = EnvelopeDraft & { from: string };

type Draft<Type extends Stamped["type"]> = Extract<Stamped, { type: Type }>;

/** Delivers an envelope to an agent of the relay, dropping it if the agent isn't connected. */
export type Deliver = (recipient: string, envelope: Envelope) => void;

type ScheduleRecord = {
  id: string;
  requester: string;
  executor: string;
  principal: string | undefined;
  text: string;
  skill: string | undefined;
  input: JsonObject | undefined;
  attachments: AttachmentRef[] | undefined;
  cron: Cron | undefined;
  trigger: TriggerChoice | undefined;
  expiresAt: Date | undefined;
  status: "proposed" | "active" | "ended";
  runs: number;
  /** When the next run of a cron schedule is due, unless its cron never matches again. */
  nextRunAt: Date | undefined;
  /** The keys of the dispatched events that start runs, which the executor's trigger subscribed the schedule to. */
  eventKeys: Set<string>;
  /** The ids of the trigger events that started runs. */
  events: Set<string>;
  timer: ReturnType<typeof setTimeout> | undefined;
};

/** A trigger schedule the relay starts already active, such as the subscription a completed task started. */
export type StartedSchedule = Pick<
  ScheduleRecord,
  "id" | "requester" | "executor" | "principal" | "text"
> & { skill: string; trigger: TriggerChoice; expiresAt: Date };

const maxTimerDelay = 2 ** 31 - 1;

const keyOf = (requester: string, id: string) => `${requester}/${id}`;

const recurOf = (
  {
    id,
    requester,
    executor,
    principal,
    text,
    skill,
    input,
    attachments,
    trigger,
    runs,
  }: ScheduleRecord,
  event: TriggerEvent | undefined,
): RecurEnvelope => ({
  type: "task.recur",
  id: crypto.randomUUID(),
  from: requester,
  to: executor,
  scheduleId: id,
  taskId: `${id}:${runs}`,
  run: runs,
  ...(principal === undefined ? {} : { principal }),
  text,
  ...(skill === undefined ? {} : { skill }),
  ...(input === undefined ? {} : { input }),
  ...(attachments === undefined ? {} : { attachments }),
  ...(event && { eventId: event.id, summary: event.summary }),
  ...(event && trigger && { event: { trigger: trigger.name } }),
});

/** Runs the schedules agents propose through a `MemoryRelay`, ending each once either party leaves. */
export class ScheduleBook {
  private readonly schedules = new Map<string, ScheduleRecord>();

  constructor(private readonly deliver: Deliver) {}

  /** Records a proposal with a cron or trigger as a schedule. */
  public propose(proposal: Draft<"task.propose">) {
    const { from, to, id, cron, trigger, expiresAt } = proposal;
    if ((!cron && !trigger) || this.schedules.has(keyOf(from, id))) return;

    this.schedules.set(keyOf(from, id), {
      id,
      requester: from,
      executor: to,
      principal: proposal.principal,
      text: proposal.text,
      skill: proposal.skill,
      input: proposal.input,
      attachments: proposal.attachments,
      cron,
      trigger,
      expiresAt: expiresAt === undefined ? undefined : new Date(expiresAt),
      status: "proposed",
      runs: 0,
      nextRunAt: undefined,
      eventKeys: new Set(),
      events: new Set(),
      timer: undefined,
    });
  }

  /** Starts a trigger schedule that needs no proposal, telling its executor to watch it. */
  public start(schedule: StartedSchedule) {
    const record: ScheduleRecord = {
      ...schedule,
      input: undefined,
      attachments: undefined,
      cron: undefined,
      status: "proposed",
      runs: 0,
      nextRunAt: undefined,
      eventKeys: new Set(),
      events: new Set(),
      timer: undefined,
    };

    this.schedules.set(keyOf(schedule.requester, schedule.id), record);
    this.launch(record);
  }

  public isSchedule(requester: string, id: string) {
    return this.schedules.has(keyOf(requester, id));
  }

  /** Starts a schedule its executor accepts, and forgets one it refuses. One that requires actions waits for `activate()`. */
  public respond(
    verdict: Draft<"task.accept" | "task.require" | "task.reject" | "error">,
  ) {
    const key = keyOf(verdict.to, verdict.replyTo);
    const schedule = this.schedules.get(key);
    if (schedule?.status !== "proposed" || schedule.executor !== verdict.from) {
      return;
    }

    if (verdict.type === "task.accept") this.launch(schedule);
    if (verdict.type === "task.reject" || verdict.type === "error") {
      this.schedules.delete(key);
    }
  }

  /** Starts a schedule whose requester's human took every action it requires. */
  public activate(requester: string, id: string) {
    const schedule = this.schedules.get(keyOf(requester, id));
    if (schedule?.status === "proposed") this.launch(schedule);
  }

  /** Starts a run of a trigger schedule for an event its executor fired, once per event. */
  public trigger({
    from,
    to,
    scheduleId,
    eventId,
    summary,
    data,
  }: Draft<"trigger.fire">) {
    const schedule = this.findTriggered(from, to, scheduleId);
    this.fireEvent(schedule, { id: eventId, summary, ...(data && { data }) });
  }

  /** Subscribes a trigger schedule to the keys of the events dispatched to it, replacing its earlier keys. */
  public subscribe({
    from,
    to,
    scheduleId,
    eventKeys,
  }: Draft<"trigger.subscribe">) {
    this.findTriggered(from, to, scheduleId).eventKeys = new Set(eventKeys);
  }

  /** Starts a run of each active schedule of the dispatching executor subscribed to one of the event's keys, once per event. */
  public dispatch({
    from,
    eventKeys,
    eventId,
    summary,
    data,
  }: Draft<"trigger.dispatch">) {
    const event = { id: eventId, summary, ...(data && { data }) };
    const subscribed = [...this.schedules.values()].filter(
      (schedule) =>
        schedule.executor === from &&
        schedule.status === "active" &&
        eventKeys.some((key) => schedule.eventKeys.has(key)),
    );

    for (const schedule of subscribed) this.fireEvent(schedule, event);
  }

  /** Ends the schedule a party ends, telling that party's own side too unless it had already ended. */
  public end({ from, to, scheduleId, reason }: Draft<"schedule.end">) {
    const requested = this.schedules.get(keyOf(from, scheduleId));
    const executing = this.schedules.get(keyOf(to, scheduleId));
    const schedule =
      requested?.executor === to
        ? requested
        : executing?.executor === from
          ? executing
          : undefined;

    if (!schedule || schedule.status === "ended") return;

    this.close(schedule);
    this.deliver(from, {
      type: "schedule.end",
      id: crypto.randomUUID(),
      from: to,
      to: from,
      scheduleId,
      reason: reason ?? `${from} ended the schedule`,
    });
  }

  /**
   * Ends the schedule `id` of `requester` once its executor lost access to an account it needs, telling both parties.
   *
   * @param requester The agent that proposed the schedule.
   * @param id The schedule's id.
   * @param reason Why the executor lost access.
   * @returns Whether `requester` has such a schedule, ended or not.
   */
  public revoke(requester: string, id: string, reason: string) {
    const schedule = this.schedules.get(keyOf(requester, id));
    if (!schedule) return false;

    if (schedule.status !== "ended") {
      this.terminate(schedule, "connection_revoked", reason);
    }

    return true;
  }

  /** Ends every schedule `name` takes part in, telling the other party, and forgets the ones still proposed. */
  public leave(name: string) {
    for (const [key, schedule] of this.schedules) {
      const { id, requester, executor, status } = schedule;
      if (requester !== name && executor !== name) continue;
      if (status === "ended") continue;
      if (status === "proposed") {
        this.schedules.delete(key);
        continue;
      }

      const other = requester === name ? executor : requester;
      this.close(schedule);
      this.deliver(other, {
        type: "schedule.end",
        id: crypto.randomUUID(),
        from: name,
        to: other,
        scheduleId: id,
        reason: `${name} disconnected`,
      });
    }
  }

  private findTriggered(executor: string, requester: string, id: string) {
    const schedule = this.schedules.get(keyOf(requester, id));
    if (
      schedule?.executor !== executor ||
      !schedule.trigger ||
      schedule.status !== "active"
    ) {
      throw new AgentJamError(
        `"${executor}" runs no active trigger schedule "${id}" for "${requester}"`,
      );
    }

    return schedule;
  }

  private launch(schedule: ScheduleRecord) {
    const {
      id,
      requester,
      executor,
      principal,
      text,
      skill,
      input,
      attachments,
      trigger,
      expiresAt,
    } = schedule;
    schedule.status = "active";
    schedule.nextRunAt =
      schedule.cron && computeNextRun(schedule.cron, new Date());

    if (trigger && skill !== undefined) {
      this.deliver(executor, {
        type: "schedule.start",
        id: crypto.randomUUID(),
        from: requester,
        to: executor,
        scheduleId: id,
        ...(principal === undefined ? {} : { principal }),
        text,
        skill,
        trigger: trigger.name,
        config: trigger.config,
        ...(input === undefined ? {} : { input }),
        ...(attachments === undefined ? {} : { attachments }),
        ...(expiresAt === undefined
          ? {}
          : { expiresAt: expiresAt.toISOString() }),
      });
    }

    this.fire(schedule);
  }

  private fire(schedule: ScheduleRecord) {
    if (schedule.status !== "active") return;
    if (schedule.expiresAt && schedule.expiresAt <= new Date()) {
      return this.expire(schedule);
    }

    const { cron, nextRunAt } = schedule;
    if (cron && nextRunAt && nextRunAt <= new Date()) {
      schedule.nextRunAt = computeNextRun(cron, new Date());
      this.open(schedule);
    }

    this.wake(schedule);
  }

  private wake(schedule: ScheduleRecord) {
    const dueAt = schedule.nextRunAt ?? schedule.expiresAt;
    if (!dueAt) return;

    const delay = Math.min(
      Math.max(dueAt.getTime() - Date.now(), 0),
      maxTimerDelay,
    );
    schedule.timer = setTimeout(() => this.fire(schedule), delay);
    schedule.timer.unref?.();
  }

  private fireEvent(schedule: ScheduleRecord, event: TriggerEvent) {
    if (schedule.events.has(event.id)) return;

    schedule.events.add(event.id);
    this.open(schedule, event);
  }

  private open(schedule: ScheduleRecord, event?: TriggerEvent) {
    schedule.runs += 1;

    const recur = recurOf(schedule, event);
    this.deliver(schedule.executor, {
      ...recur,
      ...(event?.data && { eventData: event.data }),
    });
    this.deliver(schedule.requester, recur);
  }

  private expire(schedule: ScheduleRecord) {
    this.terminate(schedule, "expired", "The schedule reached its expiry");
  }

  /** Ends a schedule on the relay's own account, telling both its parties. */
  private terminate(
    schedule: ScheduleRecord,
    code: NonNullable<ScheduleEndEnvelope["code"]>,
    reason: string,
  ) {
    const ending = (from: string, to: string): ScheduleEndEnvelope => ({
      type: "schedule.end",
      id: crypto.randomUUID(),
      from,
      to,
      scheduleId: schedule.id,
      reason,
      code,
    });

    this.close(schedule);
    this.deliver(
      schedule.requester,
      ending(schedule.executor, schedule.requester),
    );
    this.deliver(
      schedule.executor,
      ending(schedule.requester, schedule.executor),
    );
  }

  private close(schedule: ScheduleRecord) {
    schedule.status = "ended";
    clearTimeout(schedule.timer);
  }
}
