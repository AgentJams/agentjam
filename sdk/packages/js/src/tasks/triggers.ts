import { AgentJamError } from "../errors.js";
import { isInputSchema, parseTriggerValue } from "../inputs.js";
import type { DraftBody } from "../protocol.js";
import type { TriggerListing } from "../relay/relay.js";
import type {
  JsonObject,
  RunnableSkill,
  StopReason,
  TriggerActivation,
  TriggerContext,
  TriggerEvent,
  TriggerHandler,
  TriggerSchedule,
} from "../types.js";

type TriggerLink = {
  post: (to: string, body: DraftBody) => Promise<void>;
  accessOf: (schedule: TriggerSchedule) => Omit<TriggerContext, "fire">;
  onError: (error: unknown) => void;
};

type Watch = {
  schedule: TriggerSchedule;
  stopped: boolean;
  activation: Promise<TriggerActivation | void>;
};

const stopTimeoutMs = 30_000;

/** Parses a schedule's config with its trigger's config schema, when that's a Standard Schema. */
const parseSchedule = async (
  { config: schema }: TriggerHandler,
  schedule: TriggerSchedule,
): Promise<TriggerSchedule> => {
  if (!schema || !isInputSchema(schema)) return schedule;

  const parsed = await parseTriggerValue(
    schedule.trigger,
    "config",
    schema,
    schedule.config,
  );
  if ("problem" in parsed) throw new AgentJamError(parsed.problem);

  return { ...schedule, config: parsed.value as JsonObject };
};

const keyOf = (requester: string, scheduleId: string) =>
  `${requester}/${scheduleId}`;

const waitForStop = async (stopping: Promise<void>, onTimeout: () => void) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      onTimeout();
      resolve();
    }, stopTimeoutMs);
  });

  try {
    await Promise.race([stopping, timeout]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Activates the triggers of the schedules this agent executes, each from when its schedule becomes active
 * or this agent connects until the schedule ends or this agent closes. Dropped connections don't stop them.
 * Invariant: `watches` holds every schedule whose `onScheduleActive` was called and hasn't stopped or thrown.
 */
export class TriggerRunner {
  private readonly watches = new Map<string, Watch>();
  private syncing: Promise<unknown> = Promise.resolve();
  /** For each pending sync, the schedules that ended since it was requested, which it mustn't restart. */
  private readonly endings = new Set<Set<string>>();

  constructor(
    private readonly skills: RunnableSkill[],
    private readonly link: TriggerLink,
  ) {}

  /** Whether any skill declares a trigger. */
  public get declared(): boolean {
    return this.skills.some(
      ({ triggers = {} }) => Object.keys(triggers).length > 0,
    );
  }

  public offers(skill: string | undefined, trigger: string) {
    return this.triggerOf(skill, trigger) !== undefined;
  }

  /** Activates the schedule's trigger, unless this session already watches the schedule. */
  public activate(schedule: TriggerSchedule) {
    const key = keyOf(schedule.from, schedule.id);
    if (this.watches.has(key)) return;

    const trigger = this.triggerOf(schedule.skill, schedule.trigger);
    if (!trigger) {
      return this.link.onError(
        new AgentJamError(
          `Schedule ${schedule.id} runs on the "${schedule.trigger}" trigger, which the "${schedule.skill}" skill doesn't declare`,
        ),
      );
    }

    const watch: Watch = {
      schedule,
      stopped: false,
      activation: Promise.resolve(),
    };
    const fire = async ({ id, summary, data }: TriggerEvent) => {
      if (watch.stopped) return;

      await this.link.post(schedule.from, {
        type: "trigger.fire",
        scheduleId: schedule.id,
        eventId: id,
        summary,
        ...(data && { data }),
      });
    };
    const context = { ...this.link.accessOf(schedule), fire };

    this.watches.set(key, watch);
    watch.activation = Promise.resolve()
      .then(async () =>
        trigger.onScheduleActive(
          await parseSchedule(trigger, schedule),
          context,
        ),
      )
      .catch((error: unknown) => {
        if (this.watches.get(key) === watch) this.watches.delete(key);
        this.link.onError(error);
      });

    void watch.activation.then((activation) =>
      this.subscribe(schedule, watch, activation),
    );
  }

  /**
   * Stops watching the schedule `scheduleId` that `requester` requested, waiting up to 30 seconds for its `stop`.
   *
   * @param requester The schedule's requester.
   * @param scheduleId The schedule's id.
   * @param reason Why this session stops watching it.
   * @returns Whether this session watched the schedule.
   */
  public async stop(requester: string, scheduleId: string, reason: StopReason) {
    const key = keyOf(requester, scheduleId);
    for (const ended of this.endings) ended.add(key);

    return this.halt(key, reason);
  }

  public async stopAll(reason: StopReason) {
    await Promise.all(
      [...this.watches.keys()].map((key) => this.halt(key, reason)),
    );
  }

  public listWatched() {
    return [...this.watches.values()].map(({ schedule }) => ({
      requester: schedule.from,
      scheduleId: schedule.id,
    }));
  }

  /**
   * Activates the triggers of the listed schedules, and stops watching those that were watched but are neither
   * listed nor reported ended. A `list` that resolves to undefined can't list schedules, so nothing changes.
   *
   * @param list Lists the active schedules, and which of the watched ones ended.
   * @returns The schedules `list` reported ended, which the caller stops.
   */
  public sync(list: () => Promise<TriggerListing | undefined>) {
    const ended = new Set<string>();
    this.endings.add(ended);
    const reconciled = this.syncing
      .then(() => this.reconcile(list, ended))
      .finally(() => this.endings.delete(ended));

    this.syncing = reconciled;

    return reconciled;
  }

  private async subscribe(
    schedule: TriggerSchedule,
    watch: Watch,
    activation: TriggerActivation | void,
  ) {
    if (!activation?.eventKeys || watch.stopped) return;

    await this.link
      .post(schedule.from, {
        type: "trigger.subscribe",
        scheduleId: schedule.id,
        eventKeys: activation.eventKeys,
      })
      .catch(this.link.onError);
  }

  private async reconcile(
    list: () => Promise<TriggerListing | undefined>,
    ended: Set<string>,
  ) {
    const running = new Set(this.watches.keys());

    try {
      const listing = await list();
      if (!listing) return [];

      const reported = new Set([
        ...listing.schedules.map(({ from, id }) => keyOf(from, id)),
        ...listing.ended.map(({ requester, scheduleId }) =>
          keyOf(requester, scheduleId),
        ),
      ]);

      for (const schedule of listing.schedules) {
        if (!ended.has(keyOf(schedule.from, schedule.id)))
          this.activate(schedule);
      }

      await Promise.all(
        [...running]
          .filter((key) => !reported.has(key))
          .map((key) => this.halt(key, "handover")),
      );

      return listing.ended;
    } catch (error) {
      this.link.onError(error);

      return [];
    }
  }

  private async halt(key: string, reason: StopReason) {
    const watch = this.watches.get(key);
    if (!watch) return false;

    this.watches.delete(key);
    watch.stopped = true;

    const stopping = watch.activation
      .then((activation) => activation?.stop?.({ reason }))
      .catch(this.link.onError);
    await waitForStop(stopping, () =>
      this.link.onError(
        new AgentJamError(
          `The trigger of schedule ${key} didn't stop within ${stopTimeoutMs / 1000} seconds`,
        ),
      ),
    );

    return true;
  }

  private triggerOf(skill: string | undefined, trigger: string) {
    return this.skills.find(({ name }) => name === skill)?.triggers?.[trigger];
  }
}
