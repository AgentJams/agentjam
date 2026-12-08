import { MarkdownPromptRenderer } from "@4arch/strompt";
import { clockNote, timeIsUp } from "@agentjam/lib-harness";
import { tool, type Tool } from "ai";
import { z } from "zod";
import type { LogAdapter, LogProvider } from "../logs/types.js";
import { pullLogs } from "../logs/utils.js";
import { SandboxServices } from "../sandbox/services.js";
import type {
  TelemetryAdapter,
  TelemetryProvider,
} from "../telemetry/types.js";
import {
  ALERTS_FILE,
  ALERTS_SCHEMA,
  DEFAULT_ALERTS_LOOKBACK_MS,
  DEFAULT_DEPLOYS_LOOKBACK_MS,
  DEFAULT_LOOKBACK_MS,
  DEPLOYS_FILE,
  DEPLOYS_SCHEMA,
  LOG_SCHEMA,
  LOGS_DIR,
  MAX_LISTED_SERIES,
  MAX_LOG_PAGES,
  METRIC_SCHEMA,
  METRICS_DIR,
  SENTRY_EVENTS_FILE,
  SENTRY_EVENTS_SCHEMA,
} from "./constants.js";
import {
  fileNameSchema,
  timeRangeSchema,
  type DeployProvider,
  type DeploySource,
  type ErrorEventSource,
  type InvestigationAdapters,
  type InvestigationToolName,
  type PullContext,
  type PullReport,
} from "./types.js";
import {
  deployKey,
  fileSlug,
  sampleRows,
  seriesName,
  toAlertRow,
  toDeployRow,
  toErrorEventRow,
  toJsonArray,
  toJsonLines,
  toLogRow,
  toMetricCsv,
  toTimeRange,
} from "./utils.js";

const connected = <Provider extends string, Adapter>(
  adapters: Partial<Record<Provider, Adapter>>,
) =>
  (Object.entries(adapters) as [Provider, Adapter | undefined][]).flatMap(
    ([provider, adapter]) => (adapter === undefined ? [] : [provider]),
  );

const adapterFor = <Provider extends string, Adapter>(
  adapters: Partial<Record<Provider, Adapter>>,
  provider: Provider,
) => {
  const adapter = adapters[provider];

  if (adapter === undefined) {
    throw new Error(`${provider} isn't connected`);
  }

  return adapter;
};

const oldestFirst = <Row>(rows: Row[], time: (row: Row) => Date) =>
  rows.toSorted((a, b) => time(a).getTime() - time(b).getTime());

const pulled = async (
  { clock, steps, closingTool }: PullContext,
  pull: () => Promise<PullReport>,
) =>
  timeIsUp(clock)
    ? `Time is up. Call ${closingTool} now with what you have.\n${clockNote(clock, steps)}`
    : `${JSON.stringify(await pull())}\n${clockNote(clock, steps)}`;

const searchLogsTool = (
  adapters: Partial<Record<LogProvider, LogAdapter>>,
  providers: LogProvider[],
  context: PullContext,
) => {
  const querySyntax: Record<LogProvider, string> = {
    splunk:
      '"splunk": the search terms of one Splunk search command, such as `error status=500`. Pipes, brackets and backticks are refused outside quotes',
    posthog:
      '"posthog": text the log message contains, matched case-insensitively',
    datadog:
      '"datadog": Datadog log search syntax, such as `service:checkout status:error`',
  };

  const renderer = new MarkdownPromptRenderer();

  renderer.section("searchLogs", (toolSection) => {
    toolSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Pulls every log a search matches from a connected provider into a file in the sandbox, paging " +
            "through the whole result set. It only reads. The logs don't come back to you: analyse the " +
            "file with bash",
        );
      })
      .subsection("Input", (subsection) => {
        subsection
          .unorderedList(
            "The input is an object with these fields",
            (fields) => {
              fields
                .bullet(
                  `"provider": which logs to search, one of ${providers.join(", ")}`,
                )
                .bullet(
                  `"name": what to call the file, which is written as ${LOGS_DIR}/<name>.jsonl and replaces an earlier pull of the same name`,
                )
                .bullet(
                  '"query": optionally, a search in the provider\'s language',
                )
                .bullet(
                  '"traceId": optionally, only logs of this trace, as a hex trace id',
                )
                .bullet(
                  '"from" and "to": optionally, the time range as ISO 8601 date-times, the last hour by default',
                );
            },
          )
          .unorderedList('"query" is, by provider', (syntaxes) => {
            providers.forEach((provider) =>
              syntaxes.bullet(querySyntax[provider]),
            );
          });
      })
      .subsection("Output", (subsection) => {
        subsection.text(
          'JSON with "file", "rows", how many logs the file holds, its "schema", three "samples", and a ' +
            '"note" when the pull stopped before the whole result set',
        );
      });
  });

  return tool({
    description: renderer.render(),
    inputSchema: z.object({
      provider: z.enum(providers),
      name: fileNameSchema,
      query: z.string().optional(),
      traceId: z.string().optional(),
      ...timeRangeSchema.shape,
    }),
    execute: ({ provider, name, query, traceId, from, to }) =>
      pulled(context, async () => {
        const { records, complete } = await pullLogs(
          adapterFor(adapters, provider),
          { query, traceId, ...toTimeRange({ from, to }, DEFAULT_LOOKBACK_MS) },
          context.signal,
          MAX_LOG_PAGES,
        );

        const rows = records.map(toLogRow);
        const file = `${LOGS_DIR}/${fileSlug(name, provider)}.jsonl`;

        await SandboxServices.writeFile(
          context.workspace,
          file,
          toJsonLines(rows),
        );

        return {
          file,
          rows: rows.length,
          schema: LOG_SCHEMA,
          samples: sampleRows(rows),
          note: complete
            ? undefined
            : "The pull stopped before the start of the range, so the file holds only the newest logs. " +
              "Narrow the query or the time range and pull again for the rest.",
        };
      }),
  });
};

const writeAlerts = async (context: PullContext) => {
  const rows = oldestFirst(
    [...context.alerts.values()],
    (alert) => alert.changedAt,
  ).map(toAlertRow);

  await SandboxServices.writeFile(
    context.workspace,
    ALERTS_FILE,
    toJsonArray(rows),
  );

  return rows.length;
};

const getAlertTool = (
  adapters: Partial<Record<TelemetryProvider, TelemetryAdapter>>,
  providers: TelemetryProvider[],
  context: PullContext,
) => {
  const ruleIds: Record<TelemetryProvider, string> = {
    datadog: '"datadog": the monitor\'s numeric id',
    grafana: '"grafana": the alert rule\'s UID',
  };

  const renderer = new MarkdownPromptRenderer();

  renderer.section("getAlert", (toolSection) => {
    toolSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Reads an alert rule's current state, message and query, such as the rule of an alert being " +
            `investigated, and adds it to ${ALERTS_FILE} in the sandbox. It only reads`,
        );
      })
      .subsection("Input", (subsection) => {
        subsection
          .unorderedList(
            "The input is an object with these fields",
            (fields) => {
              fields
                .bullet(
                  `"provider": the rule's provider, one of ${providers.join(", ")}`,
                )
                .bullet('"ruleId": the rule\'s id, as in an alert\'s "ruleId"');
            },
          )
          .unorderedList('"ruleId" is, by provider', (ids) => {
            providers.forEach((provider) => ids.bullet(ruleIds[provider]));
          });
      })
      .subsection("Output", (subsection) => {
        subsection.text(
          'JSON with "file", "rows", how many alerts the file now holds, its "schema", and the rule\'s ' +
            'latest state change as the one of "samples"',
        );
      });
  });

  return tool({
    description: renderer.render(),
    inputSchema: z.object({
      provider: z.enum(providers),
      ruleId: z.string().min(1),
    }),
    execute: ({ provider, ruleId }) =>
      pulled(context, async () => {
        const alert = await adapterFor(adapters, provider).getAlert(ruleId);

        context.alerts.set(alert.id, alert);

        return {
          file: ALERTS_FILE,
          rows: await writeAlerts(context),
          schema: ALERTS_SCHEMA,
          samples: sampleRows([toAlertRow(alert)]),
        };
      }),
  });
};

const listAlertsTool = (
  adapters: Partial<Record<TelemetryProvider, TelemetryAdapter>>,
  providers: TelemetryProvider[],
  context: PullContext,
) => {
  const coverage: Record<TelemetryProvider, string> = {
    datadog: '"datadog": monitors\' alert, warning and recovery transitions',
    grafana: '"grafana": alerts that started firing and are still firing',
  };

  const renderer = new MarkdownPromptRenderer();

  renderer.section("listAlerts", (toolSection) => {
    toolSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Pulls every alert state change of a provider since a time, such as to find what else fired " +
            `around an incident, and adds them to ${ALERTS_FILE} in the sandbox. It only reads`,
        );
      })
      .subsection("Input", (subsection) => {
        subsection.unorderedList(
          "The input is an object with these fields",
          (fields) => {
            fields
              .bullet(
                `"provider": whose alerts to list, one of ${providers.join(", ")}`,
              )
              .bullet(
                '"since": optionally, the earliest change as an ISO 8601 date-time, a day ago by default',
              );
          },
        );
      })
      .subsection("Coverage", (subsection) => {
        subsection.unorderedList(
          "The changes listed are, by provider",
          (notes) => {
            providers.forEach((provider) => notes.bullet(coverage[provider]));
          },
        );
      })
      .subsection("Output", (subsection) => {
        subsection.text(
          'JSON with "file", "rows", how many alerts the file now holds, its "schema", three "samples" of ' +
            'the changes this call found, and a "note" with how many it found',
        );
      });
  });

  return tool({
    description: renderer.render(),
    inputSchema: z.object({
      provider: z.enum(providers),
      since: z.iso.datetime({ offset: true }).optional(),
    }),
    execute: ({ provider, since }) =>
      pulled(context, async () => {
        const { from } = toTimeRange(
          { from: since },
          DEFAULT_ALERTS_LOOKBACK_MS,
        );

        const alerts = await adapterFor(adapters, provider).listAlerts(from);

        alerts.forEach((alert) => context.alerts.set(alert.id, alert));

        return {
          file: ALERTS_FILE,
          rows: await writeAlerts(context),
          schema: ALERTS_SCHEMA,
          samples: sampleRows(
            oldestFirst(alerts, (alert) => alert.changedAt).map(toAlertRow),
          ),
          note: `${provider} had ${alerts.length} alert changes since ${from.toISOString()}.`,
        };
      }),
  });
};

const queryMetricTool = (
  adapters: Partial<Record<TelemetryProvider, TelemetryAdapter>>,
  providers: TelemetryProvider[],
  context: PullContext,
) => {
  const queryLanguages: Record<TelemetryProvider, string> = {
    datadog:
      '"datadog": a Datadog metric query, such as `avg:system.cpu.user{service:checkout} by {host}`',
    grafana:
      '"grafana": PromQL, run on the connection\'s Prometheus data source, such as `sum(rate(http_requests_total{service="checkout"}[5m])) by (code)`',
  };

  const renderer = new MarkdownPromptRenderer();

  renderer.section("queryMetric", (toolSection) => {
    toolSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Pulls every point of a metric's time series over a time range, such as an alert rule's query " +
            "around when it fired, into a file in the sandbox. It only reads. The points don't come back " +
            "to you: analyse the file with bash",
        );
      })
      .subsection("Input", (subsection) => {
        subsection
          .unorderedList(
            "The input is an object with these fields",
            (fields) => {
              fields
                .bullet(
                  `"provider": whose metrics to query, one of ${providers.join(", ")}`,
                )
                .bullet(
                  `"name": what to call the file, which is written as ${METRICS_DIR}/<name>.csv and replaces an earlier pull of the same name`,
                )
                .bullet('"query": the query, in the provider\'s language')
                .bullet(
                  '"from" and "to": optionally, the time range as ISO 8601 date-times, the last hour by default',
                );
            },
          )
          .unorderedList('"query" is, by provider', (languages) => {
            providers.forEach((provider) =>
              languages.bullet(queryLanguages[provider]),
            );
          });
      })
      .subsection("Output", (subsection) => {
        subsection.text(
          'JSON with "file", "rows", how many points the file holds, its "schema", three "samples", and a ' +
            '"note" naming the series',
        );
      });
  });

  return tool({
    description: renderer.render(),
    inputSchema: z.object({
      provider: z.enum(providers),
      name: fileNameSchema,
      query: z.string().min(1),
      ...timeRangeSchema.shape,
    }),
    execute: ({ provider, name, query, from, to }) =>
      pulled(context, async () => {
        const series = await adapterFor(adapters, provider).queryMetric({
          query,
          ...toTimeRange({ from, to }, DEFAULT_LOOKBACK_MS),
        });

        const { csv, rows } = toMetricCsv(series);
        const file = `${METRICS_DIR}/${fileSlug(name, provider)}.csv`;
        const names = series.map(seriesName);
        const unlisted = names.length - MAX_LISTED_SERIES;

        await SandboxServices.writeFile(context.workspace, file, csv);

        return {
          file,
          rows,
          schema: METRIC_SCHEMA,
          samples: sampleRows(csv.trimEnd().split("\n").slice(1)),
          note:
            `${names.length} series: ${names.slice(0, MAX_LISTED_SERIES).join("; ")}` +
            (unlisted > 0 ? `; and ${unlisted} more` : ""),
        };
      }),
  });
};

const listSentryEventsTool = (
  source: ErrorEventSource,
  context: PullContext,
) => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section("listSentryEvents", (toolSection) => {
    toolSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Pulls every event of the Sentry issue under investigation into a file in the sandbox, paging " +
            `through them all, and writes ${SENTRY_EVENTS_FILE}. It only reads. The events don't come back ` +
            "to you: analyse the file with bash",
        );
      })
      .subsection("Input", (subsection) => {
        subsection.text("An empty object.");
      })
      .subsection("Output", (subsection) => {
        subsection.text(
          'JSON with "file", "rows", how many events the file holds, its "schema", three "samples", and a ' +
            '"note" when the pull stopped before the issue\'s first event',
        );
      });
  });

  return tool({
    description: renderer.render(),
    inputSchema: z.object({}),
    execute: () =>
      pulled(context, async () => {
        const { events, complete } = await source.listEvents(context.signal);

        const rows = oldestFirst(events, (event) => event.timestamp).map(
          toErrorEventRow,
        );

        await SandboxServices.writeFile(
          context.workspace,
          SENTRY_EVENTS_FILE,
          toJsonLines(rows),
        );

        return {
          file: SENTRY_EVENTS_FILE,
          rows: rows.length,
          schema: SENTRY_EVENTS_SCHEMA,
          samples: sampleRows(rows),
          note: complete
            ? undefined
            : "The issue has more events than one pull reads, so the file holds only its newest.",
        };
      }),
  });
};

const listDeploysTool = (
  sources: Partial<Record<DeployProvider, DeploySource>>,
  providers: DeployProvider[],
  context: PullContext,
) => {
  const coverage: Record<DeployProvider, string> = {
    sentry:
      '"sentry": the releases of the Sentry project the error is in, each at its last deploy, or when it was released',
    datadog:
      '"datadog": the events a Datadog event search finds, which "query" narrows to your deploy events, such as `source:github deploy`',
    github:
      '"github": the repository\'s GitHub deployments that succeeded, or its published releases when it records no deployments',
  };

  const renderer = new MarkdownPromptRenderer();

  renderer.section("listDeploys", (toolSection) => {
    toolSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Pulls the deploys since a time, to match against when the problem began, and adds them to " +
            `${DEPLOYS_FILE} in the sandbox. It only reads`,
        );
      })
      .subsection("Input", (subsection) => {
        subsection.unorderedList(
          "The input is an object with these fields",
          (fields) => {
            fields
              .bullet(
                `"provider": where to read the deploys, one of ${providers.join(", ")}`,
              )
              .bullet(
                '"since": optionally, the earliest deploy as an ISO 8601 date-time, a week ago by default',
              )
              .bullet(
                '"query": optionally, a search narrowing the deploys, for a provider that takes one',
              );
          },
        );
      })
      .subsection("Coverage", (subsection) => {
        subsection.unorderedList(
          "The deploys listed are, by provider",
          (notes) => {
            providers.forEach((provider) => notes.bullet(coverage[provider]));
          },
        );
      })
      .subsection("Output", (subsection) => {
        subsection.text(
          'JSON with "file", "rows", how many deploys the file now holds, its "schema", three "samples" of ' +
            'the deploys this call found, and a "note" with how many it found',
        );
      });
  });

  return tool({
    description: renderer.render(),
    inputSchema: z.object({
      provider: z.enum(providers),
      since: z.iso.datetime({ offset: true }).optional(),
      query: z.string().min(1).optional(),
    }),
    execute: ({ provider, since, query }) =>
      pulled(context, async () => {
        const { from } = toTimeRange(
          { from: since },
          DEFAULT_DEPLOYS_LOOKBACK_MS,
        );

        const deploys = await adapterFor(sources, provider).listDeploys(
          from,
          query,
        );

        deploys.forEach((deploy) =>
          context.deploys.set(deployKey(deploy), deploy),
        );

        const rows = oldestFirst(
          [...context.deploys.values()],
          (deploy) => deploy.deployedAt,
        ).map(toDeployRow);

        await SandboxServices.writeFile(
          context.workspace,
          DEPLOYS_FILE,
          toJsonArray(rows),
        );

        return {
          file: DEPLOYS_FILE,
          rows: rows.length,
          schema: DEPLOYS_SCHEMA,
          samples: sampleRows(
            oldestFirst(deploys, (deploy) => deploy.deployedAt).map(
              toDeployRow,
            ),
          ),
          note: `${provider} had ${deploys.length} deploys since ${from.toISOString()}.`,
        };
      }),
  });
};

export const investigationTools = (
  {
    logs = {},
    telemetry = {},
    errorEvents,
    deploys = {},
  }: InvestigationAdapters,
  context: PullContext,
): Partial<Record<InvestigationToolName, Tool>> => {
  // INVARIANT: the tools run on the host, where the network holds the providers' credentials as connections,
  // and write only what they fetched into the sandbox, so no credential ever enters it.
  const logProviders = connected(logs);
  const telemetryProviders = connected(telemetry);
  const deployProviders = connected(deploys);

  return {
    ...(logProviders.length > 0 && {
      searchLogs: searchLogsTool(logs, logProviders, context),
    }),
    ...(telemetryProviders.length > 0 && {
      getAlert: getAlertTool(telemetry, telemetryProviders, context),
      listAlerts: listAlertsTool(telemetry, telemetryProviders, context),
      queryMetric: queryMetricTool(telemetry, telemetryProviders, context),
    }),
    ...(errorEvents !== undefined && {
      listSentryEvents: listSentryEventsTool(errorEvents, context),
    }),
    ...(deployProviders.length > 0 && {
      listDeploys: listDeploysTool(deploys, deployProviders, context),
    }),
  };
};

export const hasPullTools = ({
  logs = {},
  telemetry = {},
  errorEvents,
  deploys = {},
}: InvestigationAdapters) =>
  connected(logs).length > 0 ||
  connected(telemetry).length > 0 ||
  errorEvents !== undefined ||
  connected(deploys).length > 0;
