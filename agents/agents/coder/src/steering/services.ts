import { errorMessage } from "@agentjam/lib-errors";
import { TraceServices } from "@agentjam/lib-traces";
import {
  AgentDeclinedError,
  type IncomingMessage,
  type IncomingTask,
  type TaskInbox,
} from "@agentjam/sdk";
import { taskKey } from "../agent/utils.js";
import { TaskCheckpointCommands } from "../checkpoints/commands.js";
import { MAX_STEERING_ROUNDS, STEERING_POLL_INTERVAL_MS } from "./constants.js";
import type { Change, ChangeListener } from "./types.js";
import { constructChange, isApplied } from "./utils.js";

/**
 * The changes a requester steers one running task with: polls the task's inbox, persists every
 * change to the task's checkpoint so a resumed attempt replays the unapplied ones, and hands each
 * pending change out once, to a listener while pi runs or to whoever takes it.
 */
// Invariant: a change in `handed` is unapplied, and was handed out but not yet applied or released.
export class Steering {
  private readonly handed = new Set<Change>();
  private listener: ChangeListener | undefined;
  private polled: Promise<void> = Promise.resolve();
  private roundsLeft = MAX_STEERING_ROUNDS;
  private readonly timer: NodeJS.Timeout;

  public constructor(
    private readonly task: IncomingTask,
    private readonly inbox: TaskInbox,
    private readonly received: Change[],
  ) {
    this.timer = setInterval(
      () => void this.refresh(),
      STEERING_POLL_INTERVAL_MS,
    );
  }

  public get changes(): Change[] {
    return [...this.received];
  }

  public async hasPending() {
    await this.refresh();

    return this.getUnhanded().length > 0;
  }

  public async takePending() {
    await this.refresh();

    const pending = this.getUnhanded();

    for (const change of pending) this.handed.add(change);

    return pending;
  }

  public release(changes: Change[]) {
    for (const change of changes) this.handed.delete(change);
  }

  public async markApplied(changes: Change[]) {
    const applied = changes.filter((change) => !isApplied(change));

    if (applied.length === 0) return;

    const appliedAt = new Date();

    for (const change of applied) {
      change.appliedAt = appliedAt;
      this.handed.delete(change);
      TraceServices.record(this.task, { change });
    }

    await this.save();
  }

  public claimRound() {
    if (this.roundsLeft === 0) return false;

    this.roundsLeft--;

    return true;
  }

  public listen(listener: ChangeListener | undefined) {
    this.listener = listener;

    return this.enqueue(async () => {
      await this.poll();
      await this.hand(this.getUnhanded());
    });
  }

  public save() {
    return TaskCheckpointCommands.saveChanges(
      taskKey(this.task),
      this.received,
    );
  }

  public async stop() {
    clearInterval(this.timer);
    this.listener = undefined;
    await this.polled;
  }

  private refresh() {
    return this.enqueue(() => this.poll());
  }

  private enqueue(work: () => Promise<void>) {
    this.polled = this.polled.then(work).catch((error: unknown) => {
      console.error(
        `Couldn't take the changes to task ${this.task.id}:`,
        errorMessage(error),
      );
    });

    return this.polled;
  }

  private async poll() {
    const arrived = this.inbox.take().map(constructChange);

    if (arrived.length === 0) return;

    this.received.push(...arrived);
    await this.save();
    await this.hand(arrived);
  }

  private async hand(changes: Change[]) {
    if (!this.listener || changes.length === 0) return;

    for (const change of changes) this.handed.add(change);

    try {
      await this.listener(changes);
    } catch (error) {
      this.release(changes);

      console.error(
        `Couldn't pass ${changes.length} changes to task ${this.task.id}'s run:`,
        errorMessage(error),
      );
    }
  }

  private getUnhanded() {
    return this.received.filter(
      (change) => !isApplied(change) && !this.handed.has(change),
    );
  }
}

/**
 * Opens and finds the steering of the tasks this session runs, and declines every message that
 * isn't a change to one of them.
 */
class Services {
  private readonly open = new WeakMap<IncomingTask, Steering>();

  public start(task: IncomingTask, replayed: Change[] = []) {
    const steering = new Steering(
      task,
      task.openInbox(),
      replayed.map((change) => ({ ...change })),
    );

    this.open.set(task, steering);

    return steering;
  }

  public find(task: IncomingTask) {
    return this.open.get(task);
  }

  public async end(task: IncomingTask) {
    await this.open.get(task)?.stop();
    this.open.delete(task);
  }

  public decline({ taskId, steer }: IncomingMessage): never {
    if (taskId !== undefined && steer) {
      throw new AgentDeclinedError(
        `Task ${taskId} isn't taking changes yet, since it hasn't started working in its sandbox. ` +
          "Send the change again once it's working.",
      );
    }

    throw new AgentDeclinedError(
      "The coder only takes changes to a task it's running, sent about that task with steer. " +
        "Propose a task to ask it for work.",
    );
  }
}

export const SteeringServices = new Services();
