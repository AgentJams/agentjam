import { APICallError, RetryError } from "ai";
import {
  MAX_ERROR_CAUSE_DEPTH,
  MAX_STORED_DEPTH,
  MAX_STORED_STRING_CHARS,
  MEDIA_PART_FIELDS,
  MEDIA_PART_TYPES,
  PRIVATE_INPUT_NOTE,
  REQUEST_ID_HEADERS,
} from "./constants.js";
import type {
  AbortPayload,
  CallEndPayload,
  ErrorRecord,
  StepEndPayload,
  StepErrorPayload,
  StepStartPayload,
  StoredTrace,
  StoredTraceEvent,
  ToolPayload,
} from "./types.js";

export const truncated = (text: string, limit = MAX_STORED_STRING_CHARS) => {
  // WARNING: `toWellFormed` runs after the cut too, since slicing can split a surrogate pair, and BSON
  // and providers' JSON parsers refuse the lone half it leaves.
  const whole = text.toWellFormed();

  return whole.length <= limit
    ? whole
    : `${whole.slice(0, limit).toWellFormed()}…[${whole.length - limit} more characters]`;
};

const isMediaPart = (value: Record<string, unknown>) =>
  typeof value.type === "string" &&
  MEDIA_PART_TYPES.has(value.type) &&
  MEDIA_PART_FIELDS.some((field) => field in value);

/**
 * Copies a value into what MongoDB and a later model call can both read: strings well formed and capped, media
 * replaced by a note, bytes and functions dropped, and errors described.
 *
 * @param value Anything a model call or tool produced.
 *
 * @param depth How deep the value sits in the one being copied.
 *
 * @return A JSON-compatible copy of the value.
 */
export const storable = (value: unknown, depth = 0): unknown => {
  if (typeof value === "string") return truncated(value);

  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }

  if (typeof value === "bigint") return value.toString();

  if (typeof value !== "object") return undefined;

  if (depth >= MAX_STORED_DEPTH) return "[nested too deep]";

  if (value instanceof Date) return value.toISOString();

  if (value instanceof URL) return value.href;

  if (value instanceof Error) return errorRecord(value);

  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return `[${value.byteLength} bytes omitted]`;
  }

  if (Array.isArray(value)) {
    return value.map((item) => storable(item, depth + 1) ?? null);
  }

  const object = value as Record<string, unknown>;

  if (isMediaPart(object)) {
    return { type: "text", text: `[${String(object.type)} omitted]` };
  }

  return Object.fromEntries(
    Object.entries(object)
      .map(([key, field]) => [key, storable(field, depth + 1)])
      .filter(([, field]) => field !== undefined),
  );
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  Object.getPrototypeOf(value) === Object.prototype;

export const withoutKeys = (
  value: unknown,
  keys: ReadonlySet<string>,
): unknown => {
  if (Array.isArray(value)) return value.map((item) => withoutKeys(item, keys));

  if (!isPlainObject(value)) return value;

  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => [
      key,
      keys.has(key) ? PRIVATE_INPUT_NOTE : withoutKeys(field, keys),
    ]),
  );
};

const requestIdOf = (headers: Record<string, string> | undefined) =>
  REQUEST_ID_HEADERS.map((header) => headers?.[header]).find(Boolean);

export const errorRecord = (error: unknown, depth = 0): ErrorRecord => {
  if (!(error instanceof Error)) return { message: truncated(String(error)) };

  const inner = RetryError.isInstance(error) ? error.lastError : error.cause;

  const cause =
    inner !== undefined && depth < MAX_ERROR_CAUSE_DEPTH
      ? errorRecord(inner, depth + 1)
      : undefined;

  const requestId = APICallError.isInstance(error)
    ? requestIdOf(error.responseHeaders)
    : undefined;

  return {
    name: error.name,
    message: truncated(error.message),
    ...(error.stack && { stack: truncated(error.stack) }),
    ...(APICallError.isInstance(error) && {
      url: error.url,
      isRetryable: error.isRetryable,
      ...(error.statusCode !== undefined && { statusCode: error.statusCode }),
      ...(error.responseBody && {
        responseBody: truncated(error.responseBody),
      }),
    }),
    ...(requestId && { requestId }),
    ...(cause && { cause }),
  };
};

export const byteSize = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value) ?? "");

export const conversationId = (taskId: string, functionId: string) =>
  `${taskId}:${functionId}`;

const elapsed = (from: Date, to: Date) =>
  `${((to.getTime() - from.getTime()) / 1000).toFixed(1)}s`;

const errorLine = ({
  name,
  message,
  statusCode,
  url,
  requestId,
}: ErrorRecord) =>
  [
    name === undefined ? message : `${name}: ${message}`,
    ...(statusCode === undefined ? [] : [`status ${statusCode}`]),
    ...(url === undefined ? [] : [url]),
    ...(requestId === undefined ? [] : [`request ${requestId}`]),
  ].join(" | ");

const errorLines = (error: ErrorRecord | undefined): string[] =>
  error === undefined
    ? []
    : [
        `Error: ${errorLine(error)}`,
        ...(error.responseBody === undefined
          ? []
          : [`Response: ${error.responseBody}`]),
        ...(error.cause === undefined
          ? []
          : [`Cause: ${errorLine(error.cause)}`]),
      ];

export const traceHeader = (trace: StoredTrace) => [
  `${trace.agent} ${trace.skill ?? "task"} ${trace._id}`,
  `Status: ${trace.status} on attempt ${trace.attempt}, started ${trace.startedAt.toISOString()}` +
    (trace.endedAt === undefined
      ? ""
      : `, took ${elapsed(trace.startedAt, trace.endedAt)}`),
  `Requester: ${trace.requester}, for ${trace.principal}`,
  `Chain: ${trace.chainRoot}` +
    (trace.previousId === undefined ? "" : `, following ${trace.previousId}`),
  `Request: ${trace.text}`,
  // INVARIANT: a trace's error is the `errorRecord` its recorder wrote.
  ...errorLines(trace.error as ErrorRecord | undefined),
];

const eventSummary = ({ kind, payload }: StoredTraceEvent): string => {
  // INVARIANT: each kind's payload is the one `Recorder` writes for it.
  switch (kind) {
    case "step_start": {
      const { modelId, messages } = payload as StepStartPayload;

      return `started on ${modelId} with ${messages.length} new messages`;
    }

    case "step_end": {
      const { finishReason, usage } = payload as StepEndPayload;

      return `ended (${finishReason}), ${usage.inputTokens ?? "?"} tokens in, ${usage.outputTokens ?? "?"} out`;
    }

    case "step_error":
      return `failed: ${errorLine((payload as StepErrorPayload).error)}`;

    case "tool": {
      const { toolName, durationMs, error } = payload as ToolPayload;

      return error === undefined
        ? `ran ${toolName} in ${Math.round(durationMs)}ms`
        : `ran ${toolName} in ${Math.round(durationMs)}ms, which failed: ${errorLine(error)}`;
    }

    case "call_end": {
      const { steps, finishReason } = payload as CallEndPayload;

      return `finished after ${steps} steps (${finishReason ?? "no finish reason"})`;
    }

    case "abort": {
      const { steps, reason } = payload as AbortPayload;

      return `aborted after ${steps} steps: ${errorLine(reason)}`;
    }

    case "record":
      return `recorded ${JSON.stringify(payload)}`;

    default: {
      const unknownKind: never = kind;

      return unknownKind;
    }
  }
};

export const eventLine = (event: StoredTraceEvent, startedAt: Date) => {
  const loop = event.functionId ?? (event.kind === "record" ? "host" : "model");

  const step =
    event.stepNumber === undefined ? "" : ` step ${event.stepNumber}`;

  return `+${elapsed(startedAt, event.at)} attempt ${event.attempt} ${loop}${step} ${eventSummary(event)}`;
};

export const traceLines = (trace: StoredTrace, events: StoredTraceEvent[]) => [
  ...traceHeader(trace),
  "",
  ...events.map((event) => eventLine(event, trace.startedAt)),
];
