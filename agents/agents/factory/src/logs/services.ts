import {
  artifact,
  type Agent,
  type IncomingTask,
  type LabeledContent,
} from "@agentjam/sdk";
import { AGENT_ADDRESS } from "../agent/constants.js";
import { LOG_CONNECTIONS } from "../connections/constants.js";
import type { ConnectionAccess } from "../connections/types.js";
import { datadogConfigSchema } from "../telemetry/types.js";
import { createLogAdapter } from "./commands.js";
import {
  LOGS_ARTIFACT_KEY,
  LOGS_FILE_NAME,
  SEARCH_LOGS_SKILL_NAMES,
} from "./constants.js";
import {
  logSearchOutputSchema,
  postHogConfigSchema,
  splunkConfigSchema,
  type LogAdapter,
  type LogChoice,
  type LogConnection,
  type LogProvider,
  type LogRecord,
  type LogSearch,
  type LogSearchInput,
  type LogSearchOutput,
  type LogSearchRequest,
} from "./types.js";

class Services {
  /**
   * Searches the logs of the provider a task chose, and hands back the records that match.
   *
   * @param task The Search Logs task, whose output becomes the records found.
   * @param request The search, and the provider and connection it runs on.
   * @return The matching records as a JSON artifact.
   */
  public async searchLogs(
    task: IncomingTask,
    { search, choice }: LogSearchRequest,
  ): Promise<LabeledContent[]> {
    const { provider } = choice;
    const adapter = createLogAdapter(await this.connectionFor(task, choice));

    const output: LogSearchOutput = {
      records: (
        await task.step(
          `Searching the ${provider} logs`,
          () => adapter.search(this.toSearch(search)),
          { done: `Searched the ${provider} logs` },
        )
      ).map(({ timestamp, ...record }) => ({
        ...record,
        timestamp: timestamp.toISOString(),
      })),
    };

    await task.setOutput(
      {
        name: SEARCH_LOGS_SKILL_NAMES[provider],
        output: logSearchOutputSchema,
      },
      output,
    );

    return [
      artifact(JSON.stringify(output), {
        name: LOGS_FILE_NAME,
        mimeType: "application/json",
        key: LOGS_ARTIFACT_KEY,
      }),
    ];
  }

  public delegatedAdapters(
    agent: Agent,
    task: IncomingTask,
    choice: LogChoice | undefined,
  ): Partial<Record<LogProvider, LogAdapter>> {
    const adapters: Partial<Record<LogProvider, LogAdapter>> = {};

    if (choice !== undefined) {
      adapters[choice.provider] = {
        search: (search) => this.searchThroughTask(agent, task, choice, search),
      };
    }

    return adapters;
  }

  public searchDelegates(choice: LogChoice | undefined) {
    return choice === undefined
      ? []
      : [
          {
            agent: AGENT_ADDRESS,
            skill: SEARCH_LOGS_SKILL_NAMES[choice.provider],
          },
        ];
  }

  private async searchThroughTask(
    agent: Agent,
    task: IncomingTask,
    { provider, ...settings }: LogChoice,
    { from, to, ...search }: LogSearch,
  ): Promise<LogRecord[]> {
    const searchTask = await agent.propose(
      AGENT_ADDRESS,
      `Search the ${provider} logs for an investigation`,
      {
        skill: SEARCH_LOGS_SKILL_NAMES[provider],
        input: {
          ...settings,
          ...search,
          from: from.toISOString(),
          to: to.toISOString(),
        },
        signal: task.signal,
      },
    );

    const { records } = logSearchOutputSchema.parse(
      await searchTask.getOutput(),
    );

    return records.map(({ timestamp, ...record }) => ({
      ...record,
      timestamp: new Date(timestamp),
    }));
  }

  private toSearch({ from, to, ...search }: LogSearchInput): LogSearch {
    return { ...search, from: new Date(from), to: new Date(to) };
  }

  private async connectionFor(
    { connectionFetch, connectionConfig }: ConnectionAccess,
    choice: LogChoice,
  ): Promise<LogConnection> {
    const connection = LOG_CONNECTIONS[choice.provider];
    const fetch = connectionFetch(connection);
    const config = await connectionConfig(connection);

    switch (choice.provider) {
      case "splunk":
        return {
          provider: choice.provider,
          fetch,
          config: splunkConfigSchema.parse({
            baseUrl: config.baseUrl,
            index: choice.index,
          }),
        };

      case "posthog":
        return {
          provider: choice.provider,
          fetch,
          config: postHogConfigSchema.parse({
            host: config.baseUrl,
            projectId: choice.projectId,
          }),
        };

      case "datadog":
        return {
          provider: choice.provider,
          fetch,
          config: datadogConfigSchema.parse({ site: config.site }),
        };

      default: {
        const unknown: never = choice;

        throw new Error(`Unknown log provider: ${JSON.stringify(unknown)}`);
      }
    }
  }
}

export const LogServices = new Services();
