import { AgentJamError, describeError } from "../errors.js";
import type { TaskOutcome, TaskWatch } from "../types.js";
import type { OutgoingTask } from "./outgoing.js";

// Invariant: a group holds the keys of its open tasks and the outcomes of its ended ones, and is dropped once none are open.
type Group = { open: Set<string>; outcomes: TaskOutcome[] };

const settleOutcome = async (
  agent: string,
  taskId: string,
  proposal: Promise<OutgoingTask>,
): Promise<TaskOutcome> => {
  try {
    const task = await proposal;
    return {
      taskId,
      agent,
      status: "completed",
      artifacts: await task.result(),
    };
  } catch (error) {
    const failure =
      error instanceof Error ? error : new AgentJamError(describeError(error));
    return { taskId, agent, status: "failed", error: failure };
  }
};

/** Follows watched tasks from their proposal on, resolving each on its own, or each group once its last task ends. */
export class TaskWatches {
  private readonly groups = new Map<string, Group>();
  private readonly watched = new Set<string>();

  constructor(private readonly resolve: (outcomes: TaskOutcome[]) => void) {}

  /** Follows the task proposed to `agent` as `taskId`, counting a rejected proposal as a failed task. */
  public watch(
    agent: string,
    taskId: string,
    proposal: Promise<OutgoingTask>,
    watch: TaskWatch,
  ) {
    const key = `${agent}/${taskId}`;
    if (watch === false || this.watched.has(key)) return;

    this.watched.add(key);
    const outcome = settleOutcome(agent, taskId, proposal);

    if (watch === true) {
      void outcome.then((ended) => {
        this.watched.delete(key);
        this.resolve([ended]);
      });

      return;
    }

    const group = this.groups.get(watch) ?? { open: new Set(), outcomes: [] };
    group.open.add(key);
    this.groups.set(watch, group);
    void outcome.then((ended) => this.settle(watch, group, key, ended));
  }

  private settle(name: string, group: Group, key: string, ended: TaskOutcome) {
    this.watched.delete(key);
    group.open.delete(key);
    group.outcomes.push(ended);
    if (group.open.size > 0) return;

    this.groups.delete(name);
    this.resolve(group.outcomes);
  }
}
