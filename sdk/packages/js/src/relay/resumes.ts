import type { Envelope, RecurEnvelope } from "../protocol.js";
import { ReassignedError } from "./frames.js";
import type { Member, PeerStamped, Stamped } from "./sessions.js";

type Proposed = Extract<PeerStamped, { type: "task.propose" }>;

/** A proposed task or a schedule's run, as the relay delivered it to its executor. */
export type Started = Proposed | RecurEnvelope;

type Resumed = Extract<Envelope, { type: "task.propose" | "task.recur" }>;

/** A task or run that moved to another session of its executor, by its requester and id, with what to deliver there. */
export type MovedTask = { requester: string; id: string; envelope: Resumed };

// Invariant: `executor` runs the open task's latest attempt, and a moving task waits for another session of its executor.
type ResumableTask = {
  started: Started;
  requester: string;
  id: string;
  executor: Member;
  attempt: number;
  isAccepted: boolean;
  isMoving: boolean;
};

const maxMoves = 3;

const keyOf = (requester: string, id: string) => `${requester}/${id}`;

const idOf = (started: Started) =>
  started.type === "task.recur" ? started.taskId : started.id;

/**
 * The tasks and runs of resumable skills routed through a `MemoryRelay`, which move to another session of their
 * executor once the session running them drains or closes, as the network moves them.
 */
export class ResumeLedger {
  private readonly tasks = new Map<string, ResumableTask>();
  private readonly movedTo = new Map<string, Member>();

  /** Follows a task its executor still has to accept, or a run, which starts accepted. */
  public start(started: Started, executor: Member) {
    const id = idOf(started);

    this.tasks.set(keyOf(started.from, id), {
      started,
      requester: started.from,
      id,
      executor,
      attempt: 1,
      isAccepted: started.type === "task.recur",
      isMoving: false,
    });
  }

  public accept(requester: string, id: string) {
    const task = this.tasks.get(keyOf(requester, id));
    if (task) task.isAccepted = true;
  }

  public end(requester: string, id: string) {
    this.tasks.delete(keyOf(requester, id));
  }

  /** Keeps a task that committed to an irreversible action with its session, as the network never moves one. */
  public commit(requester: string, id: string) {
    this.tasks.delete(keyOf(requester, id));
  }

  /**
   * Marks the accepted tasks `member` runs that haven't moved too often to move to another session, and returns them
   * by requester and id.
   */
  public release(member: Member) {
    const released = this.listRunning(member).filter(
      ({ isAccepted, attempt }) => isAccepted && attempt <= maxMoves,
    );
    for (const task of released) task.isMoving = true;

    return released.map(({ requester, id }) => ({ requester, id }));
  }

  /** Moves the tasks waiting for another session of `member`'s agent to it, returning each as its next attempt. */
  public claim(member: Member): MovedTask[] {
    const moving = [...this.tasks.values()].filter(
      ({ executor, isMoving }) =>
        isMoving && executor.name === member.name && executor !== member,
    );

    return moving.map((task) => {
      const { requester, id, started } = task;
      task.executor = member;
      task.attempt += 1;
      task.isMoving = false;
      this.movedTo.set(keyOf(requester, id), member);

      const envelope: Resumed = {
        ...started,
        resumed: true,
        attempt: task.attempt,
      };

      return { requester, id, envelope };
    });
  }

  /**
   * Checks that an envelope about a task that moved comes from the session it moved to, even once it ended.
   *
   * @throws {ReassignedError} If the task moved from `sender` to another session.
   */
  public assertCurrent(envelope: Stamped, sender: Member) {
    const taskId = "taskId" in envelope ? envelope.taskId : undefined;
    if (taskId === undefined || !("to" in envelope)) return;

    const executor = this.movedTo.get(keyOf(envelope.to, taskId));
    if (executor?.name !== sender.name || executor === sender) return;

    throw new ReassignedError(`Task "${taskId}" moved to another session`);
  }

  private listRunning(member: Member) {
    return [...this.tasks.values()].filter(
      ({ executor }) => executor === member,
    );
  }
}
