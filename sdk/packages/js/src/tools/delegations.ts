import { currentTask, type IncomingTask } from "../tasks/incoming.js";
import type { OutgoingTask } from "../tasks/outgoing.js";

const maxEnded = 50;

// Invariant: `ended` holds the ids in `tasks` whose task has ended, oldest first.
class DelegationScope {
  public readonly tasks = new Map<string, OutgoingTask>();
  public readonly shown = new Map<string, Set<string>>();
  private readonly ended = new Set<string>();

  public keep(task: OutgoingTask) {
    if (this.tasks.has(task.id)) return;

    this.tasks.set(task.id, task);
    void task
      .result()
      .catch(() => {})
      .finally(() => this.recordEnd(task.id));
  }

  public forget(taskId: string) {
    this.tasks.delete(taskId);
    this.shown.delete(taskId);
    this.ended.delete(taskId);
  }

  private recordEnd(taskId: string) {
    if (!this.tasks.has(taskId)) return;

    this.ended.add(taskId);
    for (const oldest of this.ended) {
      if (this.ended.size <= maxEnded) break;
      this.forget(oldest);
    }
  }
}

/**
 * The tasks the model delegated without waiting or left waiting on its human, kept apart for each incoming task
 * they were delegated while working on, so they go once it ends, and capped in how many ended ones it keeps.
 */
export class Delegations {
  private readonly scopes = new WeakMap<IncomingTask, DelegationScope>();
  private readonly untasked = new DelegationScope();

  public keep(task: OutgoingTask) {
    this.getScope().keep(task);
  }

  public find(taskId: string) {
    return this.getScope().tasks.get(taskId);
  }

  public forget(taskId: string) {
    this.getScope().forget(taskId);
  }

  /** Whether the model has shown its human every link the task waits on. */
  public isShown(task: OutgoingTask) {
    const shown = this.getScope().shown.get(task.id);

    return task.actions.every(({ url }) => shown?.has(url));
  }

  public recordShown(task: OutgoingTask) {
    const urls = task.actions.map(({ url }) => url);
    this.getScope().shown.set(task.id, new Set(urls));
  }

  private getScope() {
    const task = currentTask();
    if (!task) return this.untasked;

    const scope = this.scopes.get(task) ?? new DelegationScope();
    this.scopes.set(task, scope);

    return scope;
  }
}
