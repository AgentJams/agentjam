import { MarkdownPromptRenderer } from "@4arch/strompt";
import type { z } from "zod";
import { LOG_CONNECTIONS } from "../../connections/constants.js";
import { LogServices } from "../../logs/services.js";
import {
  logSearchInputSchema,
  logSearchOutputSchema,
  postHogLogSearchInputSchema,
  splunkLogSearchInputSchema,
  type LogProvider,
  type LogSearchRequest,
} from "../../logs/types.js";
import {
  SEARCH_DATADOG_LOGS_SKILL_NAME,
  SEARCH_POSTHOG_LOGS_SKILL_NAME,
  SEARCH_SPLUNK_LOGS_SKILL_NAME,
} from "../constants.js";
import { defineSkill } from "../types.js";

const description = (title: string) => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(`Search ${title} Logs`, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          `Searches your ${title} logs between two times, for a query or a trace id. Only the factory ` +
            `proposes it, to itself, when the logs input of one of its skills picks ${title}.`,
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          "logs.json, and the same logs as the task's output: " +
            '{"records":[{"timestamp","message","level"?,"service"?,"traceId"?,"attributes"}]}.',
        );
      });
  });

  return renderer.render();
};

const searchLogsSkill = <Input>(
  provider: LogProvider,
  title: string,
  name: string,
  input: z.ZodType<Input>,
  readRequest: (input: Input) => LogSearchRequest,
) =>
  defineSkill({
    name,
    description: description(title),
    input,
    output: logSearchOutputSchema,
    runsAs: ["oneOff"],
    visibility: "private",
    connections: [LOG_CONNECTIONS[provider]],
    perform: (task) => LogServices.searchLogs(task, readRequest(task.input)),
  });

export const searchSplunkLogs = searchLogsSkill(
  "splunk",
  "Splunk",
  SEARCH_SPLUNK_LOGS_SKILL_NAME,
  splunkLogSearchInputSchema,
  ({ index, ...search }) => ({
    search,
    choice: { provider: "splunk", ...(index !== undefined && { index }) },
  }),
);

export const searchPostHogLogs = searchLogsSkill(
  "posthog",
  "PostHog",
  SEARCH_POSTHOG_LOGS_SKILL_NAME,
  postHogLogSearchInputSchema,
  ({ projectId, ...search }) => ({
    search,
    choice: { provider: "posthog", projectId },
  }),
);

export const searchDatadogLogs = searchLogsSkill(
  "datadog",
  "Datadog",
  SEARCH_DATADOG_LOGS_SKILL_NAME,
  logSearchInputSchema,
  (search) => ({ search, choice: { provider: "datadog" } }),
);
