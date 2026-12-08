import type { Stamped } from "./sessions.js";

type TaskRevisions = {
  /** How many deliveries each key has started. */
  counts: Map<string, number>;
  /** The revision of each keyed artifact that has started. */
  revisions: Map<string, number>;
};

const keyOf = (requester: string, id: string) => `${requester}/${id}`;

/**
 * Numbers the revisions of keyed artifacts routed through a `MemoryRelay`, per key within each task in
 * the order their first chunks arrive, and stamps each chunk with its artifact's revision.
 */
export class RevisionLedger {
  private readonly tasks = new Map<string, TaskRevisions>();

  public revise(envelope: Stamped): Stamped {
    if (envelope.type !== "task.artifact" || envelope.key === undefined) {
      return envelope;
    }

    const { artifactId, key } = envelope;
    const { counts, revisions } = this.findTask(envelope.to, envelope.taskId);
    const revision = revisions.get(artifactId) ?? (counts.get(key) ?? 0) + 1;

    if (!revisions.has(artifactId)) {
      counts.set(key, revision);
      revisions.set(artifactId, revision);
    }

    return { ...envelope, revision };
  }

  /** Forgets a task's revisions, so a restarted attempt numbers its own from 1. */
  public end(requester: string, id: string) {
    this.tasks.delete(keyOf(requester, id));
  }

  private findTask(requester: string, id: string) {
    const task = this.tasks.get(keyOf(requester, id)) ?? {
      counts: new Map(),
      revisions: new Map(),
    };

    this.tasks.set(keyOf(requester, id), task);

    return task;
  }
}
