import type { TaskEnvelope } from "../protocol.js";
import type {
  TaskEvent,
  TaskUpdate,
  TaskUpdateOptions,
  UpdateStatus,
} from "../types.js";
import type { OutgoingTask } from "./outgoing.js";

type UpdateEnvelope = Extract<TaskEnvelope, { type: "task.update" }>;

type UpdateEvent = Extract<TaskEvent, { type: "update" }>;

type UpdateSender = {
  update(text: string, options: TaskUpdateOptions): Promise<unknown>;
};

type UpdateState = {
  text: string;
  status: UpdateStatus | undefined;
  group: string | undefined;
};

export const toUpdateEvent = ({
  id,
  key = id,
  text,
  status = "completed",
  group,
}: UpdateEnvelope): UpdateEvent => ({
  type: "update",
  text,
  key,
  status,
  ...(group !== undefined && { group }),
});

/** A sent progress update, which resends its key and group with each revision. */
export class ProgressUpdate implements TaskUpdate {
  constructor(
    private readonly task: UpdateSender,
    public readonly key: string,
    private state: UpdateState,
  ) {}

  public get settled() {
    return this.state.status !== "working";
  }

  public update(text: string) {
    return this.revise({ ...this.state, text });
  }

  public complete(text = this.state.text) {
    return this.revise({ ...this.state, text, status: "completed" });
  }

  public fail(text = this.state.text) {
    return this.revise({ ...this.state, text, status: "failed" });
  }

  private async revise(state: UpdateState) {
    this.state = state;
    const { text, ...options } = state;

    await this.task.update(text, { ...options, key: this.key });
  }
}

/** Passes a delegated task's updates up to the task it was delegated as part of, grouped under the delegate, in the order they arrived. */
export class ProgressForwarder {
  // Invariant: maps each forwarded key whose latest revision is still working to that revision's text.
  private readonly working = new Map<string, string>();
  private forwarded = Promise.resolve();

  constructor(
    private readonly above: UpdateSender,
    private readonly delegate: OutgoingTask,
  ) {}

  public forward({ key, text, status, group }: UpdateEvent) {
    const forwardedKey = `${this.delegate.id}/${key}`;
    const forwardedText = group ? `${group}: ${text}` : text;

    if (status === "working") this.working.set(forwardedKey, forwardedText);
    else this.working.delete(forwardedKey);

    return this.send(forwardedKey, forwardedText, status);
  }

  /** Waits for the delegated task to end, then settles its updates still working as completed or failed alongside it. */
  public async settle() {
    const status = await this.delegate.result().then(
      () => "completed" as const,
      () => "failed" as const,
    );

    const leftover = [...this.working];
    this.working.clear();

    await Promise.all(
      leftover.map(([key, text]) => this.send(key, text, status)),
    );
  }

  private send(key: string, text: string, status: UpdateStatus) {
    const options = { key, status, group: this.delegate.to };
    const sent = this.forwarded.then(() => this.above.update(text, options));
    this.forwarded = sent.then(
      () => {},
      () => {},
    );

    return sent;
  }
}
