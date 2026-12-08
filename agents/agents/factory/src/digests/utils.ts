import { artifact } from "@agentjam/sdk";
import type { IncidentRecord } from "../incidents/types.js";
import {
  DAY_MS,
  DIGEST_CHART_KEY,
  DIGEST_CHART_MIME_TYPE,
  DIGEST_CHART_NAME,
  DIGEST_REPORT_KEY,
  DIGEST_REPORT_NAME,
  MAX_DIGEST_DAYS,
  MAX_STORED_GROUPS,
  NO_FIX_STATUSES,
  NOISY_ALERT_REPORTS,
  SHORT_FINGERPRINT_CHARS,
} from "./constants.js";
import type {
  DigestFindings,
  DigestPeriod,
  GroupChange,
  GroupKind,
  IncidentGroup,
  StoredGroup,
  Trend,
  TrendCount,
} from "./types.js";

export const digestReport = (text: string) =>
  artifact(text, {
    name: DIGEST_REPORT_NAME,
    mimeType: "text/markdown",
    key: DIGEST_REPORT_KEY,
  });

export const digestChart = (image: Uint8Array) =>
  artifact(
    new File([Uint8Array.from(image)], DIGEST_CHART_NAME, {
      type: DIGEST_CHART_MIME_TYPE,
    }),
    {
      name: DIGEST_CHART_NAME,
      mimeType: DIGEST_CHART_MIME_TYPE,
      key: DIGEST_CHART_KEY,
    },
  );

export const TRENDS: Trend[] = [
  {
    label: "Incidents opened",
    series: "opened",
    at: ({ createdAt }) => createdAt,
  },
  {
    label: "Fixes merged",
    series: "fixes merged",
    at: ({ mergedAt }) => mergedAt,
  },
  {
    label: "Fixes verified",
    series: "fixes verified",
    at: ({ verifiedAt }) => verifiedAt,
  },
  {
    label: "Errors back after a fix",
    series: "recurred",
    at: ({ recurredAt }) => recurredAt,
  },
];

export const digestPeriod = (
  now: Date,
  previous: Date | undefined,
  days: number,
): DigestPeriod => {
  const earliest = now.getTime() - MAX_DIGEST_DAYS * DAY_MS;

  return previous === undefined
    ? {
        from: new Date(now.getTime() - days * DAY_MS),
        to: now,
        sincePrevious: false,
      }
    : {
        from: new Date(Math.max(previous.getTime(), earliest)),
        to: now,
        sincePrevious: previous.getTime() >= earliest,
      };
};

const groupKey = ({ fingerprint, source, title }: IncidentRecord) =>
  // INVARIANT: two incidents without a stack trace are one problem when they came from the same
  // kind of source under the same title, whatever numbers the title carries.
  fingerprint ??
  `${source}:${title.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim()}`;

export const groupIncidents = (incidents: IncidentRecord[]): IncidentGroup[] =>
  [...Map.groupBy(incidents, groupKey)].map(([key, members]) => {
    const latest = members.at(-1)!;

    const reports = members.reduce(
      (sum, { occurrences }) => sum + occurrences,
      0,
    );

    return {
      key,
      title: latest.title,
      fingerprint: latest.fingerprint,
      latest,
      incidents: members.length,
      reports,
      status: latest.status,
      recurring:
        members.length > 1 ||
        members.some(({ recurredAt }) => recurredAt !== undefined),
      noisy:
        reports >= NOISY_ALERT_REPORTS &&
        members.every(
          ({ source, status }) =>
            source === "alert" && NO_FIX_STATUSES.includes(status),
        ),
    };
  });

const stored = ({
  key,
  incidents,
  reports,
  status,
  recurring,
  noisy,
}: StoredGroup): StoredGroup => ({
  key,
  incidents,
  reports,
  status,
  recurring,
  noisy,
});

const differs = (group: StoredGroup, before: StoredGroup) =>
  group.incidents !== before.incidents ||
  group.reports !== before.reports ||
  group.status !== before.status;

export const changedGroups = (
  groups: IncidentGroup[],
  previous: StoredGroup[],
  kind: GroupKind,
): GroupChange[] => {
  const earlier = new Map(previous.map((group) => [group.key, group]));

  return groups.flatMap((group) => {
    const before = earlier.get(group.key);

    return group[kind] &&
      (before === undefined || !before[kind] || differs(group, before))
      ? [{ group, before: before?.[kind] ? before : undefined }]
      : [];
  });
};

export const groupsToStore = (
  groups: IncidentGroup[],
  previous: StoredGroup[],
): StoredGroup[] =>
  // INVARIANT: a group the digest before held and this one didn't read again is kept as it was, so
  // it isn't reported as new when it next changes.
  [
    ...new Map(
      [...previous, ...groups].map((group) => [group.key, stored(group)]),
    ).values(),
  ].slice(-MAX_STORED_GROUPS);

const countIn = (
  incidents: IncidentRecord[],
  { at }: Trend,
  from: number,
  to: number,
) =>
  incidents.filter((incident) => {
    const time = at(incident)?.getTime();

    return time !== undefined && time >= from && time < to;
  }).length;

export const trendCounts = (
  incidents: IncidentRecord[],
  { from, to }: DigestPeriod,
): TrendCount[] => {
  const start = from.getTime();
  const end = to.getTime();

  return TRENDS.map((trend) => ({
    label: trend.label,
    current: countIn(incidents, trend, start, end),
    previous: countIn(incidents, trend, start - (end - start), start),
  })).filter(({ current, previous }) => current > 0 || previous > 0);
};

export const trendCsv = (
  incidents: IncidentRecord[],
  { from, to }: DigestPeriod,
): string | undefined => {
  const start = 2 * from.getTime() - to.getTime();
  const days = Math.ceil((to.getTime() - start) / DAY_MS);

  const rows = TRENDS.flatMap((trend) => {
    const counts = Array.from({ length: days }, (_, day) =>
      countIn(
        incidents,
        trend,
        start + day * DAY_MS,
        Math.min(start + (day + 1) * DAY_MS, to.getTime() + 1),
      ),
    );

    return counts.some((count) => count > 0)
      ? counts.map(
          (count, day) =>
            `${new Date(start + day * DAY_MS).toISOString()},${trend.series},${count}`,
        )
      : [];
  });

  return rows.length === 0
    ? undefined
    : ["timestamp,series,value", ...rows].join("\n") + "\n";
};

const plural = (count: number, noun: string) =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

const groupName = ({ title, fingerprint }: IncidentGroup) =>
  fingerprint === undefined
    ? `**${title}**`
    : `**${title}** (fingerprint \`${fingerprint.slice(0, SHORT_FINGERPRINT_CHARS)}\`)`;

const since = (before: StoredGroup | undefined, first: boolean) => {
  if (first) {
    return "";
  }

  return before === undefined
    ? " New since the previous digest."
    : ` At the previous digest: ${plural(before.incidents, "incident")}, ${plural(before.reports, "report")}, latest ${before.status}.`;
};

const recurringLine = ({ group, before }: GroupChange, first: boolean) =>
  `- ${groupName(group)}: ${plural(group.incidents, "incident")}, ${plural(group.reports, "report")}, ` +
  `latest ${group.status}.${since(before, first)} Latest incident id: ${group.latest._id.toString()}`;

const noisyLine = ({ group, before }: GroupChange, first: boolean) =>
  `- ${groupName(group)}: fired ${group.reports} times and led to no fix, latest ${group.status}.` +
  since(before, first);

/**
 * Writes a digest up: the recurring problems and noisy alerts that changed, the trend against the
 * period before, and what the chart shows, or that nothing changed.
 *
 * @param findings What the digest found, already narrowed to what changed.
 * @param chartNote What to say of the chart, or why there is none.
 * @return The digest as markdown.
 */
export const digestMarkdown = (
  { repository, period, first, recurring, noisy, trends }: DigestFindings,
  chartNote: string | undefined,
) => {
  const covers =
    `Covers ${period.from.toISOString()} to ${period.to.toISOString()}, ` +
    (period.sincePrevious
      ? "the time since the previous digest."
      : first
        ? "as the first digest of this repository, so it lists every recurring problem and noisy alert it found."
        : `the last ${MAX_DIGEST_DAYS} days, since the previous digest is older than that.`);

  const sections = [
    ...(recurring.length === 0
      ? []
      : [
          [
            "## Recurring incidents",
            ...recurring.map((change) => recurringLine(change, first)),
          ].join("\n"),
        ]),
    ...(noisy.length === 0
      ? []
      : [
          [
            "## Noisy alerts",
            ...noisy.map((change) => noisyLine(change, first)),
          ].join("\n"),
        ]),
    ...(trends.length === 0
      ? []
      : [
          [
            "## Trends",
            "| | This period | The period before |",
            "| --- | --- | --- |",
            ...trends.map(
              ({ label, current, previous }) =>
                `| ${label} | ${current} | ${previous} |`,
            ),
          ].join("\n"),
        ]),
  ];

  return (
    [
      `# Reliability digest: ${repository}`,
      covers,
      ...(sections.length === 0
        ? [
            first
              ? "The factory holds no recurring incident, noisy alert or incident activity for this repository yet."
              : "Nothing changed since the previous digest: no recurring incident or noisy alert is new or " +
                "different, and no incident was opened, fixed, verified or seen again.",
          ]
        : sections),
      ...(chartNote === undefined ? [] : [`## Chart\n${chartNote}`]),
    ].join("\n\n") + "\n"
  );
};
