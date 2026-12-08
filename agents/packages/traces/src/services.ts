import { currentTask, type IncomingTask, type TaskEnding } from "@agentjam/sdk";
import { registerTelemetry, type ModelMessage, type Telemetry } from "ai";
import type { MongoTraceStore } from "./commands.js";
import {
  CLOSE_TIMEOUT_MS,
  DEFAULT_CONVERSATIONS,
  FLUSH_EVENTS,
  FLUSH_INTERVAL_MS,
  MAX_CONVERSATION_BYTES,
  MAX_EVENT_BYTES,
  REGISTRY_KEY,
} from "./constants.js";
import type {
  AbortEvent,
  CallEndEvent,
  CallState,
  Conversation,
  OpenedTrace,
  RestoredConversation,
  StepEndEvent,
  StepErrorEvent,
  StepStartEvent,
  ToolEndEvent,
  TraceEventFields,
  TraceEventKind,
  TraceEventRecord,
  TraceHandlers,
  TraceOptions,
  TraceRegistry,
} from "./types.js";
import {
  byteSize,
  errorRecord,
  storable,
  truncated,
  withoutKeys,
} from "./utils.js";

/**
 * Writes one attempt at a task to its trace, in batches, so recording never slows the task down, and swallows
 * every failure, so a trace that can't be written never fails the task.
 */
export class Recorder {
  private readonly queue: TraceEventRecord[] = [];

  private readonly conversations = new Map<string, Conversation>();

  private readonly steps = new Map<string, number>();

  private readonly calls = new Map<string, CallState>();

  private seq = 0;

  private timer: NodeJS.Timeout | undefined;

  private writing: Promise<void>;

  private reported = false;

  private closed = false;

  constructor(
    private readonly store: MongoTraceStore,
    private readonly opened: OpenedTrace,
    private readonly kept: Set<string>,
  ) {
    this.writing = this.attempt(() => store.open(opened));
  }

  public stepStarted(event: StepStartEvent) {
    const known = this.calls.get(event.callId);

    const from =
      known && known.recorded <= event.messages.length ? known.recorded : 0;

    this.calls.set(event.callId, {
      functionId: event.functionId,
      sent: event.messages,
      recorded: event.messages.length,
    });

    this.push("step_start", {
      functionId: event.functionId,
      callId: event.callId,
      stepNumber: event.stepNumber,
      payload: {
        modelId: event.modelId,
        offset: from,
        ...(from === 0 && { instructions: event.instructions }),
        messages: event.messages.slice(from),
      },
    });
  }

  public stepEnded(event: StepEndEvent) {
    const call = this.calls.get(event.callId);
    const response = event.response.messages;

    this.push("step_end", {
      functionId: event.functionId,
      callId: event.callId,
      stepNumber: event.stepNumber,
      payload: {
        finishReason: event.finishReason,
        usage: event.usage,
        content: event.content,
        responseId: event.response.id,
        modelId: event.response.modelId,
        warnings: event.warnings,
      },
    });

    if (!call) return;

    call.recorded += response.length;

    if (event.functionId && this.kept.has(event.functionId)) {
      this.keep(event.functionId, [...call.sent, ...response]);
    }
  }

  public stepFailed(event: StepErrorEvent) {
    this.push("step_error", {
      functionId: event.functionId,
      callId: event.callId,
      stepNumber: event.stepNumber,
      payload: {
        modelId: event.modelId,
        error: errorRecord(event.error),
        instructions: event.instructions,
        messages: event.messages,
      },
    });
  }

  public toolEnded(event: ToolEndEvent) {
    this.push("tool", {
      functionId: event.functionId,
      callId: event.callId,
      payload: {
        toolName: event.toolCall.toolName,
        toolCallId: event.toolCall.toolCallId,
        durationMs: event.toolExecutionMs,
        ...(event.toolOutput.type === "tool-error" && {
          error: errorRecord(event.toolOutput.error),
        }),
      },
    });
  }

  public callEnded(event: CallEndEvent) {
    if (!("callId" in event) || !("steps" in event)) return;

    this.calls.delete(event.callId);

    this.push("call_end", {
      functionId: event.functionId,
      callId: event.callId,
      payload: {
        steps: event.steps.length,
        ...("finishReason" in event && { finishReason: event.finishReason }),
        ...("totalUsage" in event && { totalUsage: event.totalUsage }),
      },
    });
  }

  public aborted(event: AbortEvent) {
    this.calls.delete(event.callId);

    this.push("abort", {
      functionId: event.functionId,
      callId: event.callId,
      payload: { steps: event.steps.length, reason: errorRecord(event.reason) },
    });
  }

  public record(payload: unknown) {
    this.push("record", { payload });
  }

  public async close(ending: TaskEnding) {
    this.closed = true;

    const error =
      ending.status === "completed" ? undefined : errorRecord(ending.error);

    const closing = this.flush().then(() =>
      this.attempt(() =>
        this.store.close(this.opened.taskId, ending.status, error),
      ),
    );

    await Promise.race([closing, deadline(CLOSE_TIMEOUT_MS)]);
  }

  private keep(functionId: string, messages: ModelMessage[]) {
    const steps = (this.steps.get(functionId) ?? 0) + 1;

    this.steps.set(functionId, steps);
    this.conversations.set(functionId, { messages, steps });
  }

  private push(kind: TraceEventKind, { payload, ...fields }: TraceEventFields) {
    if (this.closed) return;

    const stored = storable(payload);
    const bytes = byteSize(stored);

    this.queue.push({
      taskId: this.opened.taskId,
      attempt: this.opened.attempt,
      seq: this.seq++,
      kind,
      ...fields,
      payload: bytes > MAX_EVENT_BYTES ? { omitted: true, bytes } : stored,
      at: new Date(),
    });

    if (this.queue.length >= FLUSH_EVENTS) {
      void this.flush();

      return;
    }

    this.timer ??= setTimeout(() => void this.flush(), FLUSH_INTERVAL_MS);
    this.timer.unref();
  }

  private flush() {
    clearTimeout(this.timer);
    this.timer = undefined;

    const events = this.queue.splice(0);
    const conversations = [...this.conversations];

    this.conversations.clear();

    if (events.length === 0 && conversations.length === 0) {
      return this.writing;
    }

    this.writing = this.writing.then(async () => {
      if (events.length > 0) {
        await this.attempt(() => this.store.append(events));
      }

      for (const [functionId, conversation] of conversations) {
        await this.attempt(() =>
          this.saveConversation(functionId, conversation),
        );
      }
    });

    return this.writing;
  }

  private async saveConversation(
    functionId: string,
    { messages, steps }: Conversation,
  ) {
    const stored = storable(messages) as ModelMessage[];
    const bytes = byteSize(stored);

    if (bytes > MAX_CONVERSATION_BYTES) {
      throw new Error(
        `The ${functionId} conversation is ${bytes} bytes, more than a follow-up can restore`,
      );
    }

    await this.store.saveConversation(this.opened.taskId, functionId, {
      messages: stored,
      steps,
    });
  }

  private async attempt(write: () => Promise<unknown>) {
    try {
      await write();
    } catch (error) {
      if (this.reported) return;

      this.reported = true;

      console.error(
        `Couldn't save the trace of task ${this.opened.taskId}: ${errorRecord(error).message}`,
      );
    }
  }
}

const deadline = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

const recorderOf = () => {
  const task = currentTask();

  return task && registry().recorders.get(task);
};

const guarded =
  <E>(handle: (recorder: Recorder, event: E) => void) =>
  (event: E) => {
    const recorder = recorderOf();

    if (!recorder) return;

    try {
      handle(recorder, event);
    } catch (error) {
      console.error(
        `Couldn't trace a model event: ${errorRecord(error).message}`,
      );
    }
  };

const integration: Telemetry = {
  onStepStart: guarded((recorder, event: StepStartEvent) =>
    recorder.stepStarted(event),
  ),
  onStepEnd: guarded((recorder, event: StepEndEvent) =>
    recorder.stepEnded(event),
  ),
  onStepError: guarded((recorder, event: StepErrorEvent) =>
    recorder.stepFailed(event),
  ),
  onToolExecutionEnd: guarded((recorder, event: ToolEndEvent) =>
    recorder.toolEnded(event),
  ),
  onEnd: guarded((recorder, event: CallEndEvent) => recorder.callEnded(event)),
  onAbort: guarded((recorder, event: AbortEvent) => recorder.aborted(event)),
};

const registry = (): TraceRegistry => {
  const global = globalThis as { [REGISTRY_KEY]?: TraceRegistry };

  if (!global[REGISTRY_KEY]) {
    // INVARIANT: the integration is registered once per process, however many agents or copies of this library
    // it holds, and finds each event's recorder from the task running it.
    global[REGISTRY_KEY] = { recorders: new WeakMap() };
    registerTelemetry(integration);
  }

  return global[REGISTRY_KEY];
};

const openedTrace = (
  task: IncomingTask,
  agent: string,
  privateKeys: ReadonlySet<string>,
): OpenedTrace => ({
  taskId: task.id,
  agent,
  skill: task.skill,
  principal: task.principal,
  requester: task.from,
  text: truncated(task.text),
  chainRoot: task.chain.root,
  previousId: task.previous?.id,
  input: storable(withoutKeys(task.input, privateKeys)),
  attempt: task.attempt,
});

class Services {
  public handlers(
    store: MongoTraceStore,
    agent: string,
    {
      conversations = DEFAULT_CONVERSATIONS,
      privateInputKeys = [],
    }: TraceOptions = {},
  ): TraceHandlers {
    const { recorders } = registry();
    const privateKeys = new Set(privateInputKeys);

    return {
      onTaskStarted: (task) => {
        // WARNING: a task starting while the database is disconnected goes untraced, rather than waiting on
        // writes that mongoose buffers until it connects.
        if (!store.isConnected()) return;

        recorders.set(
          task,
          new Recorder(
            store,
            openedTrace(task, agent, privateKeys),
            new Set(conversations),
          ),
        );
      },
      onTaskEnded: async (task, _context, ending) => {
        const recorder = recorders.get(task);

        recorders.delete(task);
        await recorder?.close(ending);
      },
    };
  }

  public record(task: IncomingTask, payload: unknown) {
    registry().recorders.get(task)?.record(payload);
  }

  public async records(store: MongoTraceStore, taskId: string) {
    if (!store.isConnected()) return [];

    return store.records(taskId).catch((error: unknown) => {
      console.error(
        `Couldn't read the records of task ${taskId}: ${errorRecord(error).message}`,
      );

      return [];
    });
  }

  public async restore(
    store: MongoTraceStore,
    task: IncomingTask,
    functionId: string,
  ): Promise<RestoredConversation | undefined> {
    if (!store.isConnected()) return undefined;

    try {
      const own =
        task.attempt > 1
          ? await this.conversationOf(store, task, task.id, functionId)
          : undefined;

      return (
        own ??
        (task.previous &&
          (await this.conversationOf(
            store,
            task,
            task.previous.id,
            functionId,
          )))
      );
    } catch (error) {
      console.error(
        `Couldn't restore the conversation of task ${task.id}: ${errorRecord(error).message}`,
      );

      return undefined;
    }
  }

  private async conversationOf(
    store: MongoTraceStore,
    task: IncomingTask,
    taskId: string,
    functionId: string,
  ): Promise<RestoredConversation | undefined> {
    const trace = await store.trace(taskId);

    if (trace?.principal !== task.principal) return undefined;

    const conversation = await store.conversation(taskId, functionId);

    return (
      conversation && {
        ...conversation,
        taskId,
        resumed: taskId === task.id,
        input: trace.input,
      }
    );
  }
}

export const TraceServices = new Services();
