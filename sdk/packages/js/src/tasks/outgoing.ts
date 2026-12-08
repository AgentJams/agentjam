import type { ArtifactAssembler } from "../artifacts.js";
import {
  AgentJamError,
  TaskCanceledError,
  TaskCommittedError,
  TaskFailedError,
} from "../errors.js";
import type {
  ArtifactEnvelope,
  Body,
  CancelEnvelope,
  CopiedAction,
  ParentRef,
  ProposalAction,
  TaskEnvelope,
} from "../protocol.js";
import type {
  Artifact,
  Awaitable,
  JsonObject,
  MessageReply,
  TaskEvent,
  TriggerEvent,
} from "../types.js";
import type { TaskMessageOptions } from "./incoming.js";
import type { Subscription, SubscriptionDetails } from "./scheduled.js";
import { toUpdateEvent } from "./updates.js";

/** A task delegated to another agent, returned by `propose()`. */
export interface OutgoingTask {
  /** The task's unique id, which `rate()` takes. */
  readonly id: string;
  /** The agent executing the task. */
  readonly to: string;
  /** The schedule this task is a run of, if any. */
  readonly scheduleId: string | undefined;
  /** The trigger event that started this run, if it's a run of a trigger schedule. */
  readonly event: TriggerEvent | undefined;
  /** The task this agent proposed this one as part of, or for a preparation, the schedule it prepares, if any. */
  readonly parent: ParentRef | undefined;
  /**
   * What the requester's human must still do, such as connecting an account at a link: first what the executor
   * needs before it starts, then what agents it delegated to need to go on, each naming its `origin`.
   */
  readonly actions: ProposalAction[];
  /**
   * Streams the task's events from the start, ending once the task completes.
   *
   * @returns An iterable of every event, in the order the executor produced them.
   * @throws {TaskFailedError} If the executor fails the task.
   * @throws {TaskRejectedError} If the executor declines the task after restarting.
   * @throws {TaskCanceledError} If the task is canceled.
   */
  events(): AsyncIterable<TaskEvent>;
  /**
   * Waits for the task to complete.
   *
   * @returns Every artifact since the last restart, in delivery order, keeping only the latest revision of each key.
   * @throws {TaskFailedError} If the executor fails the task.
   * @throws {TaskRejectedError} If the executor declines the task after restarting.
   * @throws {TaskCanceledError} If the task is canceled.
   */
  result(): Promise<Artifact[]>;
  /**
   * Waits for the task to complete.
   *
   * @returns The structured output the executor set, which matches its skill's `outputSchema`, or `undefined` if it set none.
   * @throws {TaskFailedError} If the executor fails the task.
   * @throws {TaskRejectedError} If the executor declines the task after restarting.
   * @throws {TaskCanceledError} If the task is canceled.
   */
  getOutput(): Promise<JsonObject | undefined>;
  /**
   * Waits for the task to complete, then returns the subscription it started when its skill declares `subscribes`:
   * a trigger schedule whose runs `runs()` or `onRun` receive until it expires or either party ends it.
   *
   * @returns The subscription, or `undefined` if the task started none, such as after opting out with `subscribe: false`.
   * @throws {TaskFailedError} If the executor fails the task.
   * @throws {TaskRejectedError} If the executor declines the task after restarting.
   * @throws {TaskCanceledError} If the task is canceled.
   */
  getSubscription(): Promise<Subscription | undefined>;
  /**
   * Asks the executor to stop, which charges a `cost_plus` task the cost it reported so far plus its markup.
   * Does nothing if the task has already ended.
   *
   * @param reason Why the task is being canceled, shown to the executor.
   * @returns Resolves once the cancellation has been sent.
   * @throws {TaskCommittedError} If the executor committed to an action it can't undo, or the task has a `flat` price
   * and its executor sent part of its result, so the task keeps running.
   */
  cancel(reason?: string): Promise<void>;
  /**
   * Sends the executor a message about this task and resolves with its reply. It reaches the
   * session running the task, in a conversation named after the task unless `options` names another.
   * With `steer`, a running task that opened its inbox takes the message as a change instead.
   *
   * @param text The message to send.
   * @param options The conversation to continue, the files to attach and whether to steer the task, plus per-call request overrides.
   * @returns The executor's reply, with its files downloaded.
   * @throws {AgentNotFoundError} If the session running the task is gone.
   * @throws {TimeoutError} If no reply arrives within the timeout.
   */
  send(text: string, options?: TaskMessageOptions): Promise<MessageReply>;
}

const failureOf = ({
  code,
  error,
  uncovered,
}: Extract<TaskEnvelope, { type: "task.fail" }>) => {
  switch (code) {
    case "action_expired":
    case "connection_revoked":
    case undefined:
      return new TaskFailedError(error, uncovered);

    case "parent_ended":
    case "owner_canceled":
    case "max_price_reached":
    case "cap_reached":
    case "insufficient_credits":
    case "reload_failed":
      return new TaskCanceledError(error, code);

    default: {
      const unknown: never = code;
      throw new AgentJamError(
        `Received an unknown failure code: ${String(unknown)}`,
      );
    }
  }
};

type TaskLink = {
  post: (body: Body<CancelEnvelope>) => Promise<void>;
  send: (text: string, options: TaskMessageOptions) => Promise<MessageReply>;
  release: () => void;
  constructAssembler: () => ArtifactAssembler;
  /** Follows the subscription the task started, as a handle its runs route to. */
  follow: (scheduleId: string, details: SubscriptionDetails) => Subscription;
};

/** What makes a task a run of a schedule. */
export type RunDetails = {
  scheduleId: string;
  event: TriggerEvent | undefined;
};

/** Where a task sits: the schedule it's a run of, the task it's part of, and the actions it starts waiting on. */
export type HandleDetails = {
  run?: RunDetails | undefined;
  parent?: ParentRef | undefined;
  actions?: ProposalAction[];
};

export class TaskHandle implements OutgoingTask {
  public readonly scheduleId: string | undefined;
  public readonly event: TriggerEvent | undefined;
  public readonly parent: ParentRef | undefined;
  private required: ProposalAction[] = [];
  private inherited: ProposalAction[] = [];
  private readonly log: TaskEvent[] = [];
  private readonly received = new Set<string>();
  private readonly outcome = Promise.withResolvers<Artifact[]>();
  private artifacts: Artifact[] = [];
  private output: JsonObject | undefined;
  private subscription: Subscription | undefined;
  private assembler: ArtifactAssembler;
  private changed = Promise.withResolvers<void>();
  private handled = Promise.resolve();
  private ended = false;

  constructor(
    public readonly id: string,
    public readonly to: string,
    private attempt: string | undefined,
    private readonly link: TaskLink,
    { run, parent, actions = [] }: HandleDetails = {},
  ) {
    this.scheduleId = run?.scheduleId;
    this.event = run?.event;
    this.parent = parent;
    this.assembler = link.constructAssembler();
    this.storeActions(actions);
    // WARNING: callers may never call result(), so a failed outcome must not surface as unhandled.
    this.outcome.promise.catch(() => {});
  }

  public async *events(): AsyncGenerator<TaskEvent> {
    let index = 0;

    while (index < this.log.length || !this.ended) {
      const event = this.log[index];
      if (event) {
        index++;
        yield event;
      } else {
        await this.changed.promise;
      }
    }

    await this.outcome.promise;
  }

  public get actions(): ProposalAction[] {
    return [...this.required, ...this.inherited];
  }

  public result(): Promise<Artifact[]> {
    return this.outcome.promise;
  }

  public async getOutput(): Promise<JsonObject | undefined> {
    await this.outcome.promise;

    return this.output;
  }

  public async getSubscription(): Promise<Subscription | undefined> {
    await this.outcome.promise;

    return this.subscription;
  }

  public async cancel(reason?: string): Promise<void> {
    if (this.ended) return;

    const canceled = new TaskCanceledError(reason ?? "The task was canceled");

    try {
      await this.link.post({
        type: "task.cancel",
        taskId: this.id,
        ...(reason === undefined ? {} : { reason }),
      });
    } catch (error) {
      if (!(error instanceof TaskCommittedError)) this.fail(canceled);
      throw error;
    }

    this.fail(canceled);
  }

  public send(text: string, options: TaskMessageOptions = {}) {
    return this.link.send(text, options);
  }

  /** Queues a restart, which starts over if `attempt`, the id of a `task.accept` or `task.require`, is a new acceptance. */
  public restart(attempt: string, actions: ProposalAction[]): Promise<void> {
    return this.enqueue(() => this.startOver(attempt, actions));
  }

  /** Marks the human's action for `provider` as taken. */
  public complete(provider: string) {
    this.required = this.required.filter(
      (action) => action.provider !== provider,
    );
  }

  /** Waits on an action the executor requires once running, in place of its earlier one for the same provider, returning whether the task is still open. */
  public requireAccess(action: ProposalAction): boolean {
    if (this.ended) return false;

    this.required = [
      ...this.required.filter(({ provider }) => provider !== action.provider),
      action,
    ];

    this.emit({ type: "actions", actions: this.actions });

    return true;
  }

  /** Replaces the actions copied from tasks the executor delegated, returning the ones newly pending. */
  public inherit(actions: CopiedAction[]): ProposalAction[] {
    const known = new Set(this.inherited.map(({ url }) => url));
    const pending = actions
      .filter(({ status }) => status === "pending")
      .map(({ kind, provider, url, origin, reason }) => ({
        kind,
        provider,
        url,
        origin,
        ...(reason === undefined ? {} : { reason }),
      }));

    const fresh = pending.filter(({ url }) => !known.has(url));
    if (this.ended || (fresh.length === 0 && pending.length === known.size)) {
      return [];
    }

    this.inherited = pending;
    this.emit({ type: "actions", actions: this.actions });

    return fresh;
  }

  /** Ends the task with an error the executor didn't report through a `task.fail`. */
  public fail(error: Error) {
    if (!this.ended) this.end(error);
  }

  /** Queues an envelope, resolving once it and everything received before it are handled. */
  public receive(envelope: TaskEnvelope): Promise<void> {
    if (this.ended || this.received.has(envelope.id)) return this.handled;

    this.received.add(envelope.id);
    return this.enqueue(() => this.handle(envelope));
  }

  private enqueue(step: () => Awaitable<void>) {
    const done = this.handled.then(step);
    this.handled = done.catch(() => {});

    return done;
  }

  private startOver(attempt: string, actions: ProposalAction[]) {
    if (this.ended || attempt === this.attempt) return;

    const reattached = this.attempt === undefined;
    this.attempt = attempt;
    this.storeActions(actions);
    if (reattached) return;

    this.artifacts = [];
    this.assembler = this.link.constructAssembler();
    this.emit({ type: "restart" });
  }

  /** Splits a verdict's actions into the executor's own and the copies of its delegates'. */
  private storeActions(actions: ProposalAction[]) {
    this.required = actions.filter(({ origin }) => origin === undefined);
    this.inherited = actions.filter(({ origin }) => origin !== undefined);
  }

  private async handle(envelope: TaskEnvelope) {
    if (this.ended) return;

    switch (envelope.type) {
      case "task.update":
        return this.emit(toUpdateEvent(envelope));

      case "task.artifact":
        return this.assemble(envelope);

      case "task.commit":
        return this.emit({ type: "commit" });

      case "task.complete": {
        const { output, subscription } = envelope;
        this.output = output;
        if (subscription?.scheduleId !== undefined) {
          const { scheduleId, skill, trigger, expiresAt } = subscription;
          this.subscription = this.link.follow(scheduleId, {
            skill,
            trigger,
            expiresAt: new Date(expiresAt),
          });
        }

        return this.end();
      }

      case "task.fail":
        return this.end(failureOf(envelope));

      default: {
        const unknown: never = envelope;
        throw new AgentJamError(
          `Received an unknown task envelope: ${JSON.stringify(unknown)}`,
        );
      }
    }
  }

  private async assemble(envelope: ArtifactEnvelope) {
    const events = await this.assembler
      .add(envelope)
      .catch((error: Error): TaskEvent[] => {
        this.fail(error);
        return [];
      });

    if (!this.ended) for (const event of events) this.emit(event);
  }

  private emit(event: TaskEvent) {
    if (event.type === "artifact") this.storeArtifact(event.artifact);
    this.log.push(event);
    this.notify();
  }

  private storeArtifact(artifact: Artifact) {
    const kept =
      artifact.key === undefined
        ? undefined
        : this.artifacts.find(({ key }) => key === artifact.key);

    if (kept && (kept.revision ?? 0) > (artifact.revision ?? 0)) return;

    this.artifacts = [
      ...this.artifacts.filter((stored) => stored !== kept),
      artifact,
    ];
  }

  private end(error?: Error) {
    this.ended = true;
    if (error) this.outcome.reject(error);
    else this.outcome.resolve(this.artifacts);

    this.link.release();
    this.notify();
  }

  private notify() {
    this.changed.resolve();
    this.changed = Promise.withResolvers();
  }
}
