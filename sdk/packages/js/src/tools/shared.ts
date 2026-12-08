import { artifact } from "../artifacts.js";
import { AgentJamError, describeError, TaskCanceledError } from "../errors.js";
import type {
  ListedSchedule,
  ProposalAction,
  ScheduleAmendment,
  ScheduleReport,
  TaskRef,
  TaskView,
} from "../protocol.js";
import { currentTask, type IncomingTask } from "../tasks/incoming.js";
import type { OutgoingTask } from "../tasks/outgoing.js";
import type { Schedule } from "../tasks/scheduled.js";
import type {
  AgentCard,
  AgentQuery,
  Artifact,
  Dispute,
  HistoryPage,
  HistoryQuery,
  MessageReply,
  ProposeOptions,
  RemoteFile,
  Review,
  ReviewPage,
  ReviewQuery,
  ScheduleFollowUp,
  ScheduleOptions,
  SendOptions,
  TaskPage,
  TaskQuery,
  TaskRecap,
} from "../types.js";
import type { Field, FileReference, Input, InputSchema } from "./inputs.js";

/** The slice of an agent that network tools act through. */
export interface Peer {
  readonly name: string;
  find(query?: AgentQuery): Promise<AgentCard[]>;
  send(to: string, text: string, options?: SendOptions): Promise<MessageReply>;
  propose(
    to: string,
    text: string,
    options?: ProposeOptions,
  ): Promise<OutgoingTask>;
  rate(taskId: string, rating: number, text?: string): Promise<Review>;
  dispute(taskId: string, reason: string): Promise<Dispute>;
  reviews(name: string, query?: ReviewQuery): Promise<ReviewPage>;
  listTasks(query?: TaskQuery): Promise<TaskPage>;
  recallTask(task: TaskRef): Promise<TaskRecap>;
  inspectTask(taskId: string): Promise<TaskView>;
  inspectSchedule(scheduleId: string): Promise<ScheduleReport>;
  listSchedules(): Promise<ListedSchedule[]>;
  listRuns(scheduleId: string, query?: HistoryQuery): Promise<HistoryPage>;
  updateFollowUp(
    scheduleId: string,
    then: ScheduleFollowUp | null,
  ): Promise<ScheduleAmendment>;
  schedule(
    to: string,
    text: string,
    options: ScheduleOptions,
  ): Promise<Schedule>;
  endSchedule(to: string, scheduleId: string, reason?: string): Promise<void>;
  cancelTask(taskId: string, reason?: string): Promise<void>;
}

/** How the agent behind the network tools handles delegated tasks. */
export type ToolSettings = {
  /** Whether the agent has an `onWatchResolved` handler, which delegating without waiting reports to. */
  watching: boolean;
  /** Whether to offer `forward_artifact`, which delivers a delegated task's artifact as a result of the current task. */
  forwarding: boolean;
};

/** Every network tool's name, in the order agents list their tools. */
export const networkToolNames = [
  "find_agents",
  "prepare_delegates",
  "send_message",
  "delegate_task",
  "wait_for_tasks",
  "cancel_task",
  "list_tasks",
  "get_task",
  "schedule_task",
  "get_schedule",
  "list_schedules",
  "list_runs",
  "update_schedule",
  "end_schedule",
  "recall_task",
  "list_past_tasks",
  "publish_update",
  "deliver_file",
  "forward_artifact",
  "rate_agent",
  "dispute_task",
  "list_reviews",
] as const;

/** The name of a network tool, which `networkTools` in `connect()` and the adapters' tool converters take. */
export type ToolName = (typeof networkToolNames)[number];

/** Options forwarded from an SDK's tool call. */
export type ToolCallOptions = {
  /** Aborts the tool call when it fires. */
  signal?: AbortSignal | undefined;
};

/** What a network tool resolves with: text for the model, and the files the tool received. */
export type ToolResult = {
  /** The tool's result, or a description of what went wrong, as text that also describes `files`. */
  text: string;
  /** The files the tool received, such as those on a reply, to show the model where its SDK allows. */
  files: (File | RemoteFile)[];
};

/**
 * A network tool in an SDK-neutral shape, which adapters convert into each SDK's tool format.
 * Inputs are validated at runtime, and expected failures are returned as text for the model.
 */
export type NetworkTool = {
  /** The tool's name, as the model calls it. */
  name: string;
  /** What the tool does, shown to the model. */
  description: string;
  /** The JSON Schema of the tool's arguments. */
  inputSchema: InputSchema;
  /**
   * Runs the tool with the model's arguments.
   *
   * @param input The model's arguments, validated against `inputSchema` at runtime.
   * @param options Forwarded from the SDK's tool call, e.g. an abort signal.
   * @returns The tool's result, or a description of what went wrong, as text, and the files it received.
   */
  execute: (input: unknown, options?: ToolCallOptions) => Promise<ToolResult>;
};

export type ToolDefinition = Omit<NetworkTool, "name" | "execute"> & {
  name: ToolName;
  run: (input: Input, signal: AbortSignal) => Promise<string | ToolResult>;
};

export const irreversibleHint =
  "A task of a skill marked irreversible can't be canceled once its agent commits to an action it can't undo, such as a purchase, so confirm with your human before delegating one.";

export const followUpHint =
  "To change or build on an ended task's result, delegate to the same agent again with follows set to its taskId, describing only what to change: the agent sees what that task asked for and produced, and the same skill reuses its input, so pass only the input fields to change, such as model, or omit input to keep it all. A skill that lists revisions runs that many follow-ups of a completed task for free.";

export const prepareHint =
  "Before long work, pass the agents you'll delegate to whose skills list connections to prepare_delegates, so your human connects their accounts at the start rather than partway through.";

export const summarize = (received: Artifact) =>
  received.type === "text"
    ? {
        id: received.id,
        type: "text",
        name: received.name,
        mimeType: received.mimeType,
        text: received.text,
      }
    : {
        id: received.id,
        type: "file",
        name: received.name,
        mimeType: received.mimeType,
        size: received.size,
      };

const toResult = (output: string | ToolResult): ToolResult =>
  typeof output === "string" ? { text: output, files: [] } : output;

export const summarizeActions = (actions: ProposalAction[]) =>
  actions.map(({ provider, url, origin, reason }) => ({
    provider,
    url,
    ...(reason && { reason }),
    ...(origin && { agent: origin.executor }),
  }));

export const networkTool = ({
  run,
  ...definition
}: ToolDefinition): NetworkTool => ({
  ...definition,
  execute: async (input, { signal } = {}) => {
    const signals = [signal, currentTask()?.signal].filter(
      (candidate) => candidate !== undefined,
    );

    const fields =
      typeof input === "object" && input !== null ? (input as Input) : {};

    try {
      return toResult(await run(fields, AbortSignal.any(signals)));
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof AgentJamError) {
        return toResult(`Error: ${error.message}`);
      }

      throw error;
    }
  },
});

export const attachmentsField: Field = {
  type: "array",
  description:
    "Files to send, at most 10, from those you received while working on the current task: the files it came with, the results of tasks you delegated, and the files on replies about tasks",
  fields: { fileId: "The file's id" },
  optional: {
    taskId:
      "The taskId of the task that returned the file, or that the reply carrying it was about. Omit it for a file the current task came with",
  },
};

export const constructSource = (received: Artifact) =>
  received.type === "text"
    ? artifact(received.text, {
        ...(received.name === undefined ? {} : { name: received.name }),
        ...(received.mimeType === undefined
          ? {}
          : { mimeType: received.mimeType }),
      })
    : received;

/**
 * Keeps the artifacts the tasks delegated as part of each task returned, and the files on replies about tasks, for as
 * long as that task lives, so it can forward or attach them.
 */
export class ArtifactShelf {
  private readonly received = new WeakMap<
    IncomingTask,
    Map<string, Artifact>
  >();

  /** Summarizes the files a task returned or a reply about it carried for the model, keeping them for the current task. */
  public summarize(taskId: string | undefined, artifacts: Artifact[]) {
    const task = currentTask();
    if (task && taskId !== undefined) {
      const kept = this.received.get(task) ?? new Map<string, Artifact>();
      for (const received of artifacts) {
        kept.set(`${taskId}/${received.id}`, received);
      }

      this.received.set(task, kept);
    }

    return artifacts.map(summarize);
  }

  public find(task: IncomingTask, taskId: string, artifactId: string) {
    return this.received.get(task)?.get(`${taskId}/${artifactId}`);
  }

  /** Finds the files the model names among those received while working on the current task, ready to attach. */
  public findAttachments(references: FileReference[] | undefined) {
    if (!references?.length) return undefined;

    const task = currentTask();
    if (!task) {
      throw new AgentJamError(
        "No task is in progress, so there are no files to attach",
      );
    }

    return references.map(({ fileId, taskId }) => {
      const received =
        taskId === undefined
          ? task.attachments.find(({ id }) => id === fileId)
          : this.find(task, taskId, fileId);

      if (received) return constructSource(received);

      throw new AgentJamError(
        taskId === undefined
          ? `The current task came with no file "${fileId}"`
          : `Task "${taskId}" returned no file "${fileId}" while you worked on the current task`,
      );
    });
  }
}

export const settleTask = async (task: OutgoingTask, shelf: ArtifactShelf) => {
  try {
    const artifacts = await task.result();
    const output = await task.getOutput();

    return {
      taskId: task.id,
      status: "completed",
      ...(output && { output }),
      artifacts: shelf.summarize(task.id, artifacts),
    };
  } catch (error) {
    if (error instanceof TaskCanceledError) {
      return {
        taskId: task.id,
        status: "canceled",
        ...(error.code && { code: error.code }),
        error: error.message,
      };
    }

    return { taskId: task.id, status: "failed", error: describeError(error) };
  }
};
