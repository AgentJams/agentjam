import { z } from "zod";
import type { AdapterOptions, DatadogConfig } from "../telemetry/types.js";
import {
  MAX_LOG_LIMIT,
  POSTHOG_PROJECT_ID_PATTERN,
  SPLUNK_INDEX_PATTERN,
} from "./constants.js";

export type LogProvider = "splunk" | "posthog" | "datadog";

export const splunkConfigSchema = z.object({
  baseUrl: z
    .url({ protocol: /^https$/ })
    .describe(
      "The Splunk REST API's base URL, such as https://acme.splunkcloud.com:8089",
    ),
  index: z
    .string()
    .regex(SPLUNK_INDEX_PATTERN)
    .optional()
    .describe(
      "The index to search. Searches the token role's default indexes when left out",
    ),
});

export type SplunkConfig = z.infer<typeof splunkConfigSchema>;

export const postHogConfigSchema = z.object({
  host: z
    .url({ protocol: /^https$/ })
    .describe(
      "The PostHog API host, such as https://us.posthog.com or https://eu.posthog.com",
    ),
  projectId: z
    .string()
    .regex(POSTHOG_PROJECT_ID_PATTERN)
    .describe("The id of the PostHog project whose logs to search"),
});

export type PostHogConfig = z.infer<typeof postHogConfigSchema>;

export type LogConnection =
  | ({ provider: "splunk" } & AdapterOptions<SplunkConfig>)
  | ({ provider: "posthog" } & AdapterOptions<PostHogConfig>)
  | ({ provider: "datadog" } & AdapterOptions<DatadogConfig>);

export interface LogSearch {
  /** A search in the provider's own language: Splunk search terms, a PostHog text match, or Datadog log search syntax. */
  query?: string | undefined;
  /** Only logs of this trace, as a hex or decimal trace id. */
  traceId?: string | undefined;
  from: Date;
  to: Date;
  limit: number;
}

export interface LogRecord {
  id?: string | undefined;
  timestamp: Date;
  message: string;
  level?: string | undefined;
  service?: string | undefined;
  traceId?: string | undefined;
  attributes: Record<string, unknown>;
}

const splunkIndexSchema = z
  .string()
  .regex(SPLUNK_INDEX_PATTERN)
  .optional()
  .describe(
    "The Splunk index to search, which defaults to the token role's default indexes",
  );

const postHogProjectIdSchema = z
  .string()
  .regex(POSTHOG_PROJECT_ID_PATTERN)
  .describe("The id of the PostHog project whose logs to search");

/** Which connected logs a skill's runs also search, and the settings a provider's credential doesn't hold. */
export const logChoiceSchema = z
  .discriminatedUnion("provider", [
    z.object({ provider: z.literal("splunk"), index: splunkIndexSchema }),
    z.object({
      provider: z.literal("posthog"),
      projectId: postHogProjectIdSchema,
    }),
    z.object({ provider: z.literal("datadog") }),
  ])
  .describe(
    "Logs to search for evidence, which asks your human to connect that provider too. Leave out to skip logs",
  );

export type LogChoice = z.infer<typeof logChoiceSchema>;

export const logSearchInputSchema = z.object({
  query: z
    .string()
    .min(1)
    .optional()
    .describe("A search in the provider's own language"),
  traceId: z.string().optional().describe("Only logs of this trace"),
  from: z.iso.datetime({ offset: true }).describe("The earliest log to find"),
  to: z.iso.datetime({ offset: true }).describe("The latest log to find"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_LOG_LIMIT)
    .describe("The most logs to return"),
});

export type LogSearchInput = z.infer<typeof logSearchInputSchema>;

/** A Search Logs task's input, split into the search to run and the logs to run it on. */
export interface LogSearchRequest {
  /** The search, as the task's input gives it. */
  search: LogSearchInput;
  /** The provider, and the settings its connection lacks, such as a Splunk index. */
  choice: LogChoice;
}

export const splunkLogSearchInputSchema = logSearchInputSchema.extend({
  index: splunkIndexSchema,
});

export const postHogLogSearchInputSchema = logSearchInputSchema.extend({
  projectId: postHogProjectIdSchema,
});

export const logSearchOutputSchema = z.object({
  records: z.array(
    z.object({
      id: z.string().optional(),
      timestamp: z.iso.datetime({ offset: true }),
      message: z.string(),
      level: z.string().optional(),
      service: z.string().optional(),
      traceId: z.string().optional(),
      attributes: z.record(z.string(), z.unknown()),
    }),
  ),
});

export type LogSearchOutput = z.infer<typeof logSearchOutputSchema>;

/** The read-only log operations every provider supports, in provider-neutral terms. */
export interface LogAdapter {
  /**
   * Finds the logs matching every given criterion, newest first.
   *
   * Precondition: `from` is before `to`, and `limit` is between 1 and `MAX_LOG_LIMIT`.
   *
   * @param search The query, trace, time range and most logs to return.
   * @return Up to `search.limit` logs.
   * @throws {RangeError} If the search breaks its precondition, or its trace id isn't one.
   */
  search(search: LogSearch): Promise<LogRecord[]>;
}

export interface SplunkSearchResults {
  results: SplunkResult[];
}

export type SplunkResult = Record<string, string | string[] | undefined>;

export interface PostHogLogsQueryResponse {
  results: PostHogLogEntry[];
  hasMore: boolean;
}

export interface PostHogLogEntry {
  uuid: string;
  timestamp: string;
  body: string;
  severity_text: string;
  trace_id: string;
  attributes: Record<string, string>;
  resource_attributes: Record<string, string>;
}

export interface DatadogLogsListResponse {
  data: DatadogLog[];
}

export interface DatadogLog {
  id: string;
  attributes: {
    timestamp: string;
    message?: string;
    status?: string;
    service?: string;
    host?: string;
    tags?: string[];
    attributes?: DatadogLogAttributes;
  };
}

export interface DatadogLogAttributes {
  [name: string]: unknown;
  trace_id?: string | number;
  dd?: { trace_id?: string | number };
}
