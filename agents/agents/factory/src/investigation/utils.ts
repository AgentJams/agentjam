import type { LogRecord } from "../logs/types.js";
import type { Alert, MetricSeries } from "../telemetry/types.js";
import {
  MAX_FILE_NAME_CHARS,
  MAX_SAMPLE_CHARS,
  SAMPLE_ROWS,
} from "./constants.js";
import type {
  Deploy,
  ErrorEvent,
  FinishedInvestigation,
  Hypothesis,
  TimeRangeInput,
} from "./types.js";

export const isTested = ({ status }: Pick<Hypothesis, "status">) =>
  status !== "untested";

/**
 * Writes an investigation's findings up as the `summary.md` kept with the evidence: what production
 * showed, the root cause that stands, and every hypothesis with the query that tested it.
 *
 * @param finished What the investigation was handed in as.
 * @return The findings as markdown.
 */
export const summaryMarkdown = ({
  summary,
  rootCause,
  hypotheses,
  forced,
  reviewed,
}: FinishedInvestigation) =>
  [
    "# What production showed",
    summary,
    "## Root cause",
    rootCause === undefined
      ? "The evidence supports no root cause."
      : `${rootCause.statement}\n\nShown by \`${rootCause.query}\`:\n\n${rootCause.output}`,
    "## Hypotheses",
    hypotheses.length === 0
      ? "None were recorded."
      : hypotheses
          .map(
            ({ id, status, statement, query, result, rejection }) =>
              `- ${id} [${status}] ${statement}` +
              (query === null ? "" : `\n  - Query: \`${query}\``) +
              (result ? `\n  - Result: ${result}` : "") +
              (rejection
                ? `\n  - Rejected by the blind review: ${rejection}`
                : ""),
          )
          .join("\n"),
    ...(forced
      ? [
          "## Note",
          "The investigation ran out of time or attempts before it passed every check, so a hypothesis whose query didn't run is listed as untested.",
        ]
      : []),
    ...(reviewed
      ? []
      : [
          "## Review",
          "The blind review of the supported hypotheses couldn't be run, so each stands on its query alone.",
        ]),
  ].join("\n\n") + "\n";

export const truncate = (text: string, maxChars: number) =>
  text.length > maxChars
    ? `${text.slice(0, maxChars)}… [${text.length - maxChars} more characters]`
    : text;

export const toTimeRange = (
  { from, to }: TimeRangeInput,
  lookbackMs: number,
) => {
  const end = to === undefined ? new Date() : new Date(to);

  return {
    from:
      from === undefined
        ? new Date(end.getTime() - lookbackMs)
        : new Date(from),
    to: end,
  };
};

export const fileSlug = (name: string | undefined, fallback: string) =>
  (name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_FILE_NAME_CHARS) || fallback;

export const toLogRow = ({
  timestamp,
  level,
  service,
  message,
  traceId,
  id,
  attributes,
}: LogRecord) => ({
  timestamp: timestamp.toISOString(),
  level: level ?? null,
  service: service ?? null,
  message,
  traceId: traceId ?? null,
  id: id ?? null,
  attributes,
});

export const toAlertRow = ({ changedAt, ...alert }: Alert) => ({
  ...alert,
  changedAt: changedAt.toISOString(),
});

export const toDeployRow = ({ deployedAt, ...deploy }: Deploy) => ({
  ...deploy,
  deployedAt: deployedAt.toISOString(),
});

export const toErrorEventRow = ({ timestamp, ...event }: ErrorEvent) => ({
  ...event,
  timestamp: timestamp.toISOString(),
});

export const deployKey = ({ source, version, deployedAt }: Deploy) =>
  `${source}|${version}|${deployedAt.getTime()}`;

export const toJsonLines = (rows: unknown[]) =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join("");

export const toJsonArray = (rows: unknown[]) =>
  `${JSON.stringify(rows, null, 1)}\n`;

export const seriesName = ({ name, labels }: MetricSeries) => {
  const pairs = Object.entries(labels)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`);

  return pairs.length === 0 ? name : `${name}{${pairs.join(",")}}`;
};

const csvField = (value: string) =>
  /[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;

export const toMetricCsv = (series: MetricSeries[]) => {
  const rows = series.flatMap((one) =>
    one.points.map(
      ({ timestamp, value }) =>
        `${timestamp.toISOString()},${csvField(seriesName(one))},${value}`,
    ),
  );

  return {
    csv: ["timestamp,series,value", ...rows].join("\n") + "\n",
    rows: rows.length,
  };
};

const shortened = (value: unknown): unknown => {
  if (typeof value === "string") {
    return truncate(value, MAX_SAMPLE_CHARS);
  }

  if (Array.isArray(value)) {
    return value.map(shortened);
  }

  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, shortened(inner)]),
    );
  }

  return value;
};

export const sampleRows = (rows: unknown[]) => {
  const picked =
    rows.length <= SAMPLE_ROWS
      ? rows
      : [rows[0], rows[Math.floor(rows.length / 2)], rows.at(-1)];

  return picked.map(shortened);
};
