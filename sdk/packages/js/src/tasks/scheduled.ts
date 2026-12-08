import type {
  ActionOrigin,
  Body,
  ParentRef,
  ProposalAction,
  ScheduleEndEnvelope,
} from "../protocol.js";
import type { OutgoingTask } from "./outgoing.js";

/** A recurring task delegated to another agent, returned by `schedule()`. */
export interface Schedule {
  /** The schedule's unique id. */
  readonly id: string;
  /** The agent executing the runs. */
  readonly to: string;
  /** What the requester's human must still do before the first run, such as connecting an account at a link. */
  readonly actions: ProposalAction[];
  /** When the schedule stops running, if it ever does. */
  readonly expiresAt: Date | undefined;
  /**
   * Streams the schedule's runs as they start, including runs that started while this agent was
   * offline. Each run is yielded once, and the stream ends once the schedule ends. Runs that start while nothing
   * reads the stream, and those left unread once the last reader stops, go to `onRun` instead.
   *
   * @returns An iterable of runs, in the order they started.
   */
  runs(): AsyncIterable<OutgoingTask>;
  /**
   * Streams the follow-ups the relay proposed on this agent's behalf after runs that met the schedule's `then`
   * condition, as they're proposed. Each is yielded once, and the stream ends once the schedule ends. Follow-ups
   * proposed while nothing reads the stream, and those left unread once the last reader stops, go to `onFollowUp`.
   *
   * @returns An iterable of follow-up tasks, in the order they were proposed.
   */
  followUps(): AsyncIterable<OutgoingTask>;
  /**
   * Waits for the schedule to end, whichever party or the relay ended it.
   *
   * @returns Why the schedule ended.
   */
  ended(): Promise<string>;
  /**
   * Stops the schedule so no more runs start, leaving a run in progress to finish. Does nothing
   * if the schedule has already ended.
   *
   * @param reason Why the schedule is ending, shown to the executor.
   * @returns Resolves once the ending has been sent.
   */
  end(reason?: string): Promise<void>;
}

const isSameOrigin = (first?: ActionOrigin, second?: ActionOrigin) =>
  first?.requester === second?.requester &&
  first?.taskId === second?.taskId &&
  first?.executor === second?.executor;

/** Takes a task a reader is about to receive, returning what to call once the reader moves on from it. */
type Receiver = (task: OutgoingTask) => () => void;

export type ScheduleLink = {
  post: (body: Body<ScheduleEndEnvelope>) => Promise<void>;
  /** Called once per run `runs()` yields, to collect it once it ends and `handled` resolves. */
  collect: (run: OutgoingTask, handled: Promise<void>) => void;
  /** Takes a run that no reader of `runs()` will yield. */
  handRun: (run: OutgoingTask) => void;
  /** Takes a follow-up that no reader of `followUps()` will yield. */
  handFollowUp: (task: OutgoingTask) => void;
  release: () => void;
};

/** The subscription a delegated task started, returned by `getSubscription()`: a schedule running on `skill`'s `trigger`. */
export interface Subscription extends Schedule {
  /** The executor's skill that declares the trigger. */
  readonly skill: string;
  /** The trigger whose events each start a run. */
  readonly trigger: string;
  /** When the subscription ends, unless either party ends it sooner. */
  readonly expiresAt: Date;
}

/** What a subscription starts with: the trigger it runs on and when it expires. */
export type SubscriptionDetails = Pick<
  Subscription,
  "skill" | "trigger" | "expiresAt"
>;

/** What a schedule starts with: the actions it waits on, the task it was proposed as part of, and its expiry. */
export type ScheduleDetails = {
  actions?: ProposalAction[];
  parent?: ParentRef | undefined;
  expiresAt?: Date | undefined;
};

// Invariant: `queued` holds tasks not yet yielded and is empty while the feed neither holds them nor has readers,
// and `known` every task ever added, so each task is handled once.
class TaskFeed {
  private readonly queued: OutgoingTask[] = [];
  private readonly known = new Set<string>();
  private readers = 0;
  private isHolding = true;

  constructor(private readonly reroute: (task: OutgoingTask) => void) {}

  public get size() {
    return this.queued.length;
  }

  private get isQueueing() {
    return this.isHolding || this.readers > 0;
  }

  /** Queues a task for the feed's readers, or reroutes it while it neither holds tasks nor has readers, unless it was added before. */
  public add(task: OutgoingTask) {
    if (this.known.has(task.id)) return false;

    this.known.add(task.id);
    if (this.isQueueing) this.queued.push(task);
    else this.reroute(task);

    return true;
  }

  public shift() {
    return this.queued.shift();
  }

  public addReader() {
    this.readers++;
  }

  public removeReader() {
    this.readers--;
    this.rerouteUnread();
  }

  public stopHolding() {
    this.isHolding = false;
    this.rerouteUnread();
  }

  private rerouteUnread() {
    if (this.isQueueing) return;

    for (const task of this.queued.splice(0)) this.reroute(task);
  }
}

export class ScheduleHandle implements Schedule {
  private readonly runFeed = new TaskFeed((run) => this.link.handRun(run));
  private readonly followUpFeed = new TaskFeed((task) =>
    this.link.handFollowUp(task),
  );
  private readonly ending = Promise.withResolvers<string>();
  private changed = Promise.withResolvers<void>();
  private closed = false;
  public actions: ProposalAction[];
  public readonly parent: ParentRef | undefined;
  public readonly expiresAt: Date | undefined;

  constructor(
    public readonly id: string,
    public readonly to: string,
    private readonly link: ScheduleLink,
    { actions = [], parent, expiresAt }: ScheduleDetails = {},
  ) {
    this.actions = actions;
    this.parent = parent;
    this.expiresAt = expiresAt;
  }

  public runs(): AsyncIterable<OutgoingTask> {
    return this.read(this.runFeed, (run) => {
      const handled = Promise.withResolvers<void>();
      this.link.collect(run, handled.promise);

      return handled.resolve;
    });
  }

  public followUps(): AsyncIterable<OutgoingTask> {
    return this.read(this.followUpFeed);
  }

  public ended(): Promise<string> {
    return this.ending.promise;
  }

  public async end(reason?: string): Promise<void> {
    if (this.closed) return;

    this.close(reason ?? "The requester ended the schedule");
    await this.link.post({
      type: "schedule.end",
      scheduleId: this.id,
      ...(reason === undefined ? {} : { reason }),
    });
  }

  /** Queues a run for `runs()`, or hands it to the agent while nothing reads them, unless it was added before. */
  public add(run: OutgoingTask) {
    if (this.runFeed.add(run)) this.notify();
  }

  /** Queues a follow-up for `followUps()`, or hands it to the agent while nothing reads them, unless it was added before. */
  public addFollowUp(task: OutgoingTask) {
    if (this.followUpFeed.add(task)) this.notify();
  }

  /** Marks the human's action for `provider` as taken, the one copied from the preparation `origin` when it's set. */
  public complete(provider: string, origin?: ActionOrigin) {
    this.actions = this.actions.filter(
      (action) =>
        action.provider !== provider || !isSameOrigin(action.origin, origin),
    );
  }

  /** Waits on an action the executor requires in place of its own earlier one for the same provider, returning whether the schedule is still open. */
  public requireAccess(action: ProposalAction): boolean {
    if (this.closed) return false;

    this.actions = [
      ...this.actions.filter(
        ({ provider, origin }) => origin || provider !== action.provider,
      ),
      action,
    ];

    return true;
  }

  /** Hands the runs and follow-ups held since the schedule was accepted to the agent, unless something reads them. */
  public stopHolding() {
    this.runFeed.stopHolding();
    this.followUpFeed.stopHolding();
  }

  /** Ends the schedule without telling the executor, such as when the executor or relay ended it. */
  public close(reason: string) {
    if (this.closed) return;

    this.closed = true;
    this.ending.resolve(reason);
    this.link.release();
    this.notify();
  }

  /** Reads `feed` as a reader from when a loop starts iterating it until the loop stops. */
  private read(
    feed: TaskFeed,
    receive: Receiver = () => () => {},
  ): AsyncIterable<OutgoingTask> {
    return {
      [Symbol.asyncIterator]: () => {
        feed.addReader();
        return this.drain(feed, receive);
      },
    };
  }

  private async *drain(
    feed: TaskFeed,
    receive: Receiver,
  ): AsyncGenerator<OutgoingTask> {
    try {
      while (feed.size > 0 || !this.closed) {
        const task = feed.shift();
        if (!task) {
          await this.changed.promise;
          continue;
        }

        const release = receive(task);
        try {
          yield task;
        } finally {
          release();
        }
      }
    } finally {
      feed.removeReader();
    }
  }

  private notify() {
    this.changed.resolve();
    this.changed = Promise.withResolvers();
  }
}

export class SubscriptionHandle extends ScheduleHandle implements Subscription {
  declare public readonly expiresAt: Date;
  public readonly skill: string;
  public readonly trigger: string;

  constructor(
    id: string,
    to: string,
    link: ScheduleLink,
    { skill, trigger, expiresAt }: SubscriptionDetails,
  ) {
    super(id, to, link, { expiresAt });
    this.skill = skill;
    this.trigger = trigger;
  }
}
