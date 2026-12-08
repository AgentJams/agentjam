import type { Model } from "@agentjam/lib-database";
import type { IncomingTask, TaskEnding } from "@agentjam/sdk";
import type { ModelMessage, Telemetry } from "ai";
import type { Trace, TraceConversation, TraceEvent } from "./models.js";
import type { Recorder } from "./services.js";

export type TraceEventKind =
  | "step_start"
  | "step_end"
  | "step_error"
  | "tool"
  | "call_end"
  | "abort"
  | "record";

export type TraceStatus = "running" | TaskEnding["status"];

export type TraceModels = {
  traces: Model<typeof Trace>;
  events: Model<typeof TraceEvent>;
  conversations: Model<typeof TraceConversation>;
};

export type OpenedTrace = {
  taskId: string;
  agent: string;
  skill: string | undefined;
  principal: string;
  requester: string;
  text: string;
  chainRoot: string;
  previousId: string | undefined;
  input: unknown;
  attempt: number;
};

export type TraceEventRecord = {
  taskId: string;
  attempt: number;
  seq: number;
  kind: TraceEventKind;
  functionId?: string | undefined;
  callId?: string | undefined;
  stepNumber?: number | undefined;
  payload: unknown;
  at: Date;
};

export type TraceEventFields = Pick<
  TraceEventRecord,
  "functionId" | "callId" | "stepNumber"
> & { payload: unknown };

export type StoredTrace = Trace;

export type StoredTraceEvent = TraceEvent;

export type Conversation = {
  messages: ModelMessage[];
  steps: number;
};

export type StoredConversation = {
  messages: unknown[];
  steps: number;
};

export type RestoredConversation = Conversation & {
  taskId: string;
  resumed: boolean;
  // INVARIANT: the input as its trace stored it, so the keys `privateInputKeys` names are blanked.
  input: unknown;
};

export type TraceRegistry = {
  recorders: WeakMap<IncomingTask, Recorder>;
};

export type TraceOptions = {
  conversations?: string[];
  privateInputKeys?: string[];
};

export type TraceHandlers = {
  onTaskStarted: (task: IncomingTask) => void;
  onTaskEnded: (
    task: IncomingTask,
    context: unknown,
    ending: TaskEnding,
  ) => Promise<void>;
};

export type ErrorRecord = {
  name?: string;
  message: string;
  stack?: string;
  statusCode?: number;
  url?: string;
  isRetryable?: boolean;
  requestId?: string;
  responseBody?: string;
  cause?: ErrorRecord;
};

export type CallState = {
  functionId: string | undefined;
  sent: ModelMessage[];
  recorded: number;
};

export type StepStartEvent = Parameters<
  NonNullable<Telemetry["onStepStart"]>
>[0];

export type StepEndEvent = Parameters<NonNullable<Telemetry["onStepEnd"]>>[0];

export type StepErrorEvent = Parameters<
  NonNullable<Telemetry["onStepError"]>
>[0];

export type ToolEndEvent = Parameters<
  NonNullable<Telemetry["onToolExecutionEnd"]>
>[0];

export type CallEndEvent = Parameters<NonNullable<Telemetry["onEnd"]>>[0];

export type AbortEvent = Parameters<NonNullable<Telemetry["onAbort"]>>[0];

export type StepStartPayload = { modelId: string; messages: unknown[] };

export type StepEndPayload = {
  finishReason: string;
  usage: { inputTokens?: number; outputTokens?: number };
};

export type StepErrorPayload = { error: ErrorRecord };

export type ToolPayload = {
  toolName: string;
  durationMs: number;
  error?: ErrorRecord;
};

export type CallEndPayload = { steps: number; finishReason?: string };

export type AbortPayload = { steps: number; reason: ErrorRecord };
