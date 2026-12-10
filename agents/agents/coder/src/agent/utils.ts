import {
  ACCEPTANCE_FILE,
  judgeRows,
  type Acceptance,
  type LedgerRow,
} from "@agentjam/lib-harness";
import { artifact, type IncomingTask } from "@agentjam/sdk";
import type { z } from "zod";
import type { TaskKey } from "../checkpoints/types.js";
import type { StoredSecret } from "../credentials/types.js";
import { secretDescription } from "../credentials/utils.js";
import type {
  ChangedLines,
  PullRequestInfo,
  ReviewComment,
} from "../github/types.js";
import { issueReference } from "../github/utils.js";
import {
  DATA_RETAINING_MODELS,
  MAX_REVIEW_COMMENTS,
  MODEL_THINKING_LEVELS,
  QUESTION_REPLY_TIMEOUT_MS,
} from "../pi/constants.js";
import type {
  GateFile,
  InvestigationFile,
  PlanFile,
  ReviewFile,
  SupportedModel,
  ThinkingLevel,
} from "../pi/types.js";
import {
  REVIEW_FEEDBACK_TRIGGER_NAME,
  REVIEW_SUBSCRIPTION_DAYS,
} from "../reviews/constants.js";
import type { PullRequestsInfoFile } from "../splits/types.js";
import type { Change } from "../steering/types.js";
import { SCREENSHOT_ROLE_PATTERN } from "../task/constants.js";
import type {
  Media,
  ProveFile,
  Recording,
  Recordings,
  ScanFile,
  Screenshot,
  Screenshots,
  Verification,
} from "../task/types.js";
import {
  ACCEPTANCE_ARTIFACT_KEY,
  ANSWER_ARTIFACT_KEY,
  INVESTIGATION_ARTIFACT_KEY,
  INVESTIGATION_REPORT_ARTIFACT_KEY,
  MAX_REPORTED_ENTRIES,
  MAX_REPORTED_PROBLEM_LENGTH,
  MAX_TITLE_LENGTH,
  MONITOR_REVIEWS_SKILL_NAME,
  PLAN_ARTIFACT_KEY,
  PLAN_REPORT_ARTIFACT_KEY,
  PULL_REQUEST_INFO_ARTIFACT_KEY,
  PULL_REQUESTS_INFO_ARTIFACT_KEY,
  RECORDING_ARTIFACT_KEY_PREFIX,
  RECORDING_LABELS,
  REPORT_ARTIFACT_KEY,
  REVIEW_ARTIFACT_KEY,
  REVIEW_ROUNDS_ARTIFACT_KEY,
  SCREENSHOT_ARTIFACT_KEY_PREFIX,
  SCREENSHOT_LABELS,
  SECRETS_ARTIFACT_KEY,
} from "./constants.js";
import type {
  DeliveryLabels,
  LedgerReview,
  LinkedIssue,
  PlacedComments,
  PullRequestInfoFile,
  ReplyTally,
} from "./types.js";

export const midTaskMessages = () =>
  "The agent may message you mid-task with a link for granting repository access, so reply " +
  "once it's granted, or with a question from the coding agent, so reply with the answer " +
  `within ${QUESTION_REPLY_TIMEOUT_MS / 60_000} minutes, or it goes on with its own assumption.`;

export const fallbackTitle = (taskText: string) => {
  const firstLine = taskText.trim().split("\n")[0] ?? "";

  return firstLine.length > MAX_TITLE_LENGTH
    ? `${firstLine.slice(0, MAX_TITLE_LENGTH - 1)}…`
    : firstLine || "Changes from AgentJam Coder";
};

export const pullRequestBody = (
  body: string,
  stackedOn: PullRequestInfo | undefined,
  linkIssue: LinkedIssue | undefined,
  media: Media,
) =>
  [
    stackedOn && `Stacked on #${stackedOn.number}.`,
    body,
    mediaLine(media),
    linkIssue &&
      `${linkIssue.closes ? "Closes" : "Related to"} ${issueReference(linkIssue.url)}`,
  ]
    .filter(Boolean)
    .join("\n\n");

export const mediaLine = ({ shots, recordings }: Media) => {
  const delivered = [
    { count: shots.taken.length, one: "a screenshot", many: "screenshots" },
    { count: recordings.taken.length, one: "a recording", many: "recordings" },
  ].filter(({ count }) => count > 0);

  if (delivered.length === 0) return undefined;

  const listed = delivered
    .map(({ count, one, many }) => (count === 1 ? one : many))
    .join(" and ");

  const isSingular = delivered.length === 1 && delivered[0]!.count === 1;

  return (
    `${listed.charAt(0).toUpperCase()}${listed.slice(1)} of this change ${isSingular ? "was" : "were"} ` +
    "delivered with the AgentJam task that opened this pull request."
  );
};

export const resultReport = (
  outcome: string,
  summary: string,
  notes: string[],
) =>
  [outcome, summary.trim() && `## Summary\n\n${summary.trim()}`, ...notes]
    .filter(Boolean)
    .join("\n\n");

export const judgedRows = (
  rows: LedgerRow[],
  acceptance: Acceptance | undefined,
) =>
  judgeRows(
    rows,
    (acceptance?.rows ?? []).map(({ id, met, reason }) => ({
      id,
      pass: met,
      note: reason,
    })),
  );

const acceptanceLine = ({ id, text, verdict, note }: LedgerRow) => {
  const standing = { pass: "met", fail: "not met", open: "not judged" }[
    verdict
  ];

  return `- **${id}** (${standing}): ${text}${note ? ` Reviewer: ${note}` : ""}`;
};

export const acceptanceNotes = ({ rows, repair, comments }: LedgerReview) => {
  if (rows.length === 0) {
    return [];
  }

  const judged = rows.some(({ verdict }) => verdict !== "open");

  const how = judged
    ? "A reviewer that hadn't seen the coding conversation judged the change against each acceptance row" +
      `${repair ? ", again after one round of repairs" : ""}.`
    : "The review of the change against its acceptance rows left no verdicts, so the rows weren't judged.";

  const noted =
    comments.length > 0
      ? `\n\nThe reviewer also noted:\n\n${entries(comments.map(({ path, line, body }) => `\`${path}:${line}\`: ${body}`))}`
      : "";

  return [
    `## Acceptance\n\n${how}\n\n${rows.map(acceptanceLine).join("\n")}${noted}`,
  ];
};

export const gateNotes = (gate: GateFile | undefined) => {
  if (gate === undefined || gate.overridden.length === 0) {
    return [];
  }

  const problems = gate.overridden.map(
    (problem) =>
      `\`\`\`\`text\n${problem.slice(0, MAX_REPORTED_PROBLEM_LENGTH)}\n\`\`\`\``,
  );

  return [
    "## Open problems at delivery\n\nThe change was delivered although its last finish check " +
      `still found:\n\n${problems.join("\n\n")}`,
  ];
};

const entries = (lines: string[]) => {
  const shown = lines.slice(0, MAX_REPORTED_ENTRIES);
  const unlisted = lines.length - shown.length;

  return [...shown, ...(unlisted > 0 ? [`And ${unlisted} more.`] : [])]
    .map((line) => `- ${line}`)
    .join("\n");
};

const scanGap = (
  scan: ScanFile | undefined,
  tool: string,
  looksFor: string,
) => {
  const status = scan?.tools[tool];

  if (status === "ran") {
    return [];
  }

  const why =
    status === undefined
      ? "wasn't run"
      : status === "missing"
        ? "isn't installed"
        : "failed to run";

  return [`The changed lines weren't scanned for ${looksFor}: ${tool} ${why}.`];
};

const proveProblem = ({ command, withFix, withoutFix }: ProveFile) => {
  if (withFix.exitCode !== 0) {
    return `\`${command}\` fails with the change in place.`;
  }

  return withoutFix?.timedOut
    ? `\`${command}\` timed out without the change, so nothing shows its tests cover what the change does.`
    : `\`${command}\` still passes without the change, so its tests don't cover what the change does.`;
};

/**
 * Describes how a change was checked, from the records `dev` left in the task directory: what a
 * recorded check verified, what none did, and the problems they found that were left as they are.
 *
 * @param verification What `dev check`, `dev prove` and `dev scan` last recorded.
 * @return The report's "Verification" section.
 */
export const verificationNotes = ({ checks, prove, scan }: Verification) => {
  const results = checks?.results ?? [];
  const findings = scan?.findings ?? [];

  const scanners = Object.entries(scan?.tools ?? {})
    .filter(([, status]) => status === "ran")
    .map(([tool]) => tool);

  const verified = [
    ...results
      .filter(({ exitCode }) => exitCode === 0)
      .map(
        ({ command, project, kind }) =>
          `\`${command}\` passed in \`${project}\` (${kind}).`,
      ),
    ...(prove?.proved
      ? [
          `The tests \`${prove.command}\` runs pass with the change and fail without it.`,
        ]
      : []),
    ...(scanners.length > 0 && findings.length === 0
      ? [`${scanners.join(" and ")} found nothing on the changed lines.`]
      : []),
  ];

  const unverified = [
    ...(checks === undefined
      ? ["The repository's checks weren't run on the change."]
      : []),
    ...(checks !== undefined && results.length === 0
      ? ["No project's checks cover the changed files, so none ran."]
      : []),
    ...(checks !== undefined && checks.unchecked.length > 0
      ? [
          `No detected project holds these changed files, so no check covers them: ${checks.unchecked
            .slice(0, MAX_REPORTED_ENTRIES)
            .map((file) => `\`${file}\``)
            .join(", ")}.`,
        ]
      : []),
    ...(prove === undefined
      ? ["No test was shown to fail without the change."]
      : []),
    ...scanGap(scan, "gitleaks", "secrets"),
    ...scanGap(scan, "semgrep", "unsafe code"),
  ];

  const problems = [
    ...results
      .filter(({ exitCode }) => exitCode !== 0)
      .map(
        ({ command, project, kind, exitCode, timedOut }) =>
          `\`${command}\` ${timedOut ? "timed out" : `failed with exit code ${exitCode}`} in \`${project}\` (${kind}).`,
      ),
    ...(prove !== undefined && !prove.proved ? [proveProblem(prove)] : []),
    ...findings.map(
      ({ tool, rule, file, line, message }) =>
        `${tool} \`${rule}\` at \`${file}:${line}\`: ${message}`,
    ),
  ];

  return [
    [
      "## Verification",
      `**Verified**\n\n${verified.length > 0 ? entries(verified) : "- No recorded check passed."}`,
      unverified.length > 0 && `**Not verified**\n\n${entries(unverified)}`,
      problems.length > 0 &&
        `**Problems left as they are**\n\n${entries(problems)}`,
    ]
      .filter(Boolean)
      .join("\n\n"),
  ];
};

const shownScreenshot = (name: string, delivered: string[]) => {
  const [, page, role] = SCREENSHOT_ROLE_PATTERN.exec(name) ?? [];

  const named = (other: string) =>
    `${page === undefined ? "" : `${page}-`}${other}.png`;

  if (role === "before") {
    return delivered.includes(named("after"))
      ? [
          `\`${name}\` and \`${named("after")}\`: the page before the change, and with it.`,
        ]
      : [
          `\`${name}\`: the page before the change. No after screenshot came with it, so ` +
            "nothing here shows the page with the change.",
        ];
  }

  if (role === "after") {
    return delivered.includes(named("before"))
      ? []
      : [
          `\`${name}\`: the page with the change. No before screenshot came with it, so ` +
            "nothing here shows how the page looked without the change.",
        ];
  }

  return [`\`${name}\``];
};

const deliveryNotes = (
  { heading, kind, command }: DeliveryLabels,
  shown: string[],
  { skipped, otherFiles }: Screenshots | Recordings,
) => {
  if (shown.length + skipped.length + otherFiles === 0) {
    return [];
  }

  const left = [
    ...skipped.map(({ name, reason }) => `\`${name}\`: ${reason}.`),
    ...(otherFiles > 0
      ? [
          `${otherFiles} other ${otherFiles === 1 ? "file" : "files"} in the ${kind}s ` +
            `directory, not named as \`${command}\` names a ${kind}.`,
        ]
      : []),
  ];

  return [
    [
      `## ${heading}`,
      `**Delivered with this report**\n\n${entries(shown.length > 0 ? shown : ["None."])}`,
      ...(left.length > 0 ? [`**Not delivered**\n\n${entries(left)}`] : []),
    ].join("\n\n"),
  ];
};

export const screenshotNotes = (shots: Screenshots) => {
  const delivered = shots.taken.map(({ name }) => name);
  const shown = delivered.flatMap((name) => shownScreenshot(name, delivered));

  return deliveryNotes(SCREENSHOT_LABELS, shown, shots);
};

export const recordingNotes = (recordings: Recordings) =>
  deliveryNotes(
    RECORDING_LABELS,
    recordings.taken.map(({ name }) => `\`${name}\``),
    recordings,
  );

export const mediaNotes = ({ shots, recordings }: Media) => [
  ...screenshotNotes(shots),
  ...recordingNotes(recordings),
];

export const withMedia = (result: string, media: Media) =>
  [result, ...mediaNotes(media)].join("\n\n");

export const recordingArtifact = ({ name, stream }: Recording) =>
  artifact(stream, {
    name,
    mimeType: "video/webm",
    key: `${RECORDING_ARTIFACT_KEY_PREFIX}${name.replace(/\.webm$/, "")}`,
  });

export const screenshotArtifact = ({ name, bytes }: Screenshot) =>
  artifact(new File([bytes], name, { type: "image/png" }), {
    name,
    mimeType: "image/png",
    key: `${SCREENSHOT_ARTIFACT_KEY_PREFIX}${name.replace(/\.png$/, "")}`,
  });

export const acceptanceArtifact = (acceptance: Acceptance) =>
  artifact(JSON.stringify(acceptance, null, 2), {
    name: ACCEPTANCE_FILE,
    mimeType: "application/json",
    key: ACCEPTANCE_ARTIFACT_KEY,
  });

export const coldStartNote = (continueFrom: string) =>
  `## Started without the earlier conversation\n\nThe conversation of task ${continueFrom} was no ` +
  "longer kept for this repository, so this work started from the request alone rather than from " +
  "what that task found.";

export const withChangesNote = (result: string, changes: Change[]) => {
  if (changes.length === 0) return result;

  const listed = changes
    .map(
      ({ text, appliedAt }) =>
        `- ${appliedAt ? "Applied" : "Not applied"}: ${text.replace(/\s+/g, " ").trim()}`,
    )
    .join("\n");

  const unapplied = changes.some(({ appliedAt }) => appliedAt === undefined)
    ? "\n\nA change not applied came after the task's last steering round, so propose a follow-up with it."
    : "";

  return `${result}\n\n## Changes during the task\n\nYou steered the task with these changes, oldest first:\n\n${listed}${unapplied}`;
};

export const labelNote = (labelFailure: string | undefined) =>
  labelFailure === undefined
    ? ""
    : `\n\nThe labels couldn't be added: ${labelFailure}`;

export const ciReport = (result: string, ciResult: string) =>
  `${result}\n\n## CI\n\n${ciResult}`;

export const reviewSubscriptionNote = () =>
  `A one-off task subscribes you to "${MONITOR_REVIEWS_SKILL_NAME}" on the pull request it opens or ` +
  `pushes to for ${REVIEW_SUBSCRIPTION_DAYS} days, unless you already watch it, so each round of ` +
  "reviewers' comments is addressed as it comes in, with the task's model and monitorCi, until the " +
  "pull request is merged or closed. Propose the task with subscribe set to false to opt out. A " +
  "scheduled run can't subscribe you, so its pull-request.md says how to schedule the watch instead.";

export const withReviewsHint = (
  text: string,
  { repository, number }: PullRequestInfoFile,
) =>
  `${text}\n\n## Review comments\n\nTo have reviewers' comments on this pull request ` +
  `addressed as they come in, schedule this agent's "${MONITOR_REVIEWS_SKILL_NAME}" skill ` +
  `with the schedule_task tool on its "${REVIEW_FEEDBACK_TRIGGER_NAME}" trigger, with config ` +
  `${JSON.stringify({ repository, pullRequest: number })}. Each run addresses one round of ` +
  "feedback, and the schedule ends once the pull request is merged or closed.";

export const secretsReport = (
  outcome: string,
  added: string[],
  deleted: string[],
  remaining: StoredSecret[],
) =>
  artifact(
    [
      outcome,
      added.length > 0 &&
        `## Added\n\n${added.map((secret) => `- ${secret}`).join("\n")}`,
      deleted.length > 0 &&
        `## Deleted\n\n${deleted.map((secret) => `- ${secret}`).join("\n")}`,
      `## Still stored\n\n${
        remaining.length > 0
          ? remaining
              .map((secret) => `- ${secretDescription(secret)}`)
              .join("\n")
          : "None."
      }`,
    ]
      .filter(Boolean)
      .join("\n\n"),
    {
      name: "secrets.md",
      mimeType: "text/markdown",
      key: SECRETS_ARTIFACT_KEY,
    },
  );

export const pullRequestInfoArtifact = (info: PullRequestInfoFile) =>
  artifact(JSON.stringify(info, null, 2), {
    name: "pull-request.json",
    mimeType: "application/json",
    key: PULL_REQUEST_INFO_ARTIFACT_KEY,
  });

export const pullRequestsInfoArtifact = (info: PullRequestsInfoFile) =>
  artifact(JSON.stringify(info, null, 2), {
    name: "pull-requests.json",
    mimeType: "application/json",
    key: PULL_REQUESTS_INFO_ARTIFACT_KEY,
  });

export const reviewRoundReport = (
  round: number,
  pushedSha: string | undefined,
  tally: ReplyTally,
  summary: string,
  ciResult: string | undefined,
) => {
  const outcome = [
    pushedSha ? `Pushed ${pushedSha.slice(0, 7)}.` : "Pushed no changes.",
    `Replied to ${tally.replied} ${tally.replied === 1 ? "thread" : "threads"} and resolved ${tally.resolved}.`,
    tally.commented && "Answered the review summaries in a comment.",
    tally.failures.length > 0 &&
      `Couldn't post ${tally.failures.length}: ${tally.failures.join("; ")}`,
  ]
    .filter(Boolean)
    .join(" ");

  return [
    `## Round ${round}`,
    outcome,
    summary.trim() && `### Summary\n\n${summary.trim()}`,
    ciResult && `### CI\n\n${ciResult}`,
  ]
    .filter(Boolean)
    .join("\n\n");
};

export const reviewRoundsReport = (
  url: string,
  rounds: string[],
  ending?: string,
) =>
  artifact(
    [
      ending
        ? `Watched ${url} for review feedback.`
        : `Addressed review feedback on ${url}.`,
      ...rounds,
      rounds.length === 0 && ending && "No review feedback arrived.",
      ending && `## Ended\n\n${ending}`,
    ]
      .filter(Boolean)
      .join("\n\n"),
    {
      name: "reviews.md",
      mimeType: "text/markdown",
      key: REVIEW_ROUNDS_ARTIFACT_KEY,
    },
  );

export const report = (text: string) =>
  artifact(text, {
    name: "pull-request.md",
    mimeType: "text/markdown",
    key: REPORT_ARTIFACT_KEY,
  });

export const investigationArtifact = (investigation: InvestigationFile) =>
  artifact(JSON.stringify(investigation, null, 2), {
    name: "investigation.json",
    mimeType: "application/json",
    key: INVESTIGATION_ARTIFACT_KEY,
  });

export const investigationReport = (
  repository: string,
  { realBug, rootCause, confidence, suggestedFix, files }: InvestigationFile,
  summary: string,
  media: Media,
) =>
  artifact(
    [
      `# Investigation of ${repository}`,
      `**Real bug:** ${realBug ? "yes" : "no"}, with ${confidence} confidence`,
      `## Root cause\n\n${rootCause}`,
      `## Suggested fix\n\n${suggestedFix}`,
      `## Files\n\n${files.map((file) => `- \`${file}\``).join("\n") || "None"}`,
      `## Summary\n\n${summary}`,
      ...mediaNotes(media),
    ].join("\n\n"),
    {
      name: "investigation.md",
      mimeType: "text/markdown",
      key: INVESTIGATION_REPORT_ARTIFACT_KEY,
    },
  );

export const planArtifact = (plan: PlanFile) =>
  artifact(JSON.stringify(plan, null, 2), {
    name: "plan.json",
    mimeType: "application/json",
    key: PLAN_ARTIFACT_KEY,
  });

const describeStep = (
  { title, description, acceptance }: PlanFile["steps"][number],
  index: number,
) =>
  [
    `### ${index + 1}. ${title}`,
    description,
    acceptance.length > 0 &&
      `Done when:\n\n${acceptance.map((result) => `- ${result}`).join("\n")}`,
  ]
    .filter(Boolean)
    .join("\n\n");

export const planReport = (
  repository: string,
  { summary, steps, openQuestions }: PlanFile,
) =>
  artifact(
    [
      `# Plan for ${repository}`,
      summary,
      `## Steps\n\n${steps.map(describeStep).join("\n\n")}`,
      `## Open questions\n\n${openQuestions.map((question) => `- ${question}`).join("\n") || "None"}`,
    ].join("\n\n"),
    {
      name: "plan.md",
      mimeType: "text/markdown",
      key: PLAN_REPORT_ARTIFACT_KEY,
    },
  );

export const answerArtifact = (answer: string) =>
  artifact(answer, {
    name: "answer.md",
    mimeType: "text/markdown",
    key: ANSWER_ARTIFACT_KEY,
  });

export const placeComments = (
  comments: ReviewComment[],
  changedLines: ChangedLines,
): PlacedComments => {
  const inline = comments
    .filter(({ path, line }) => changedLines.get(path)?.has(line))
    .slice(0, MAX_REVIEW_COMMENTS);

  return {
    inline,
    folded: comments.filter((comment) => !inline.includes(comment)),
  };
};

const describeComment = ({ path, line, body }: ReviewComment) =>
  `**\`${path}\` line ${line}**\n\n${body}`;

export const reviewBody = (summary: string, folded: ReviewComment[]) =>
  [
    summary,
    folded.length > 0 &&
      `### Other comments\n\n${folded.map(describeComment).join("\n\n")}`,
  ]
    .filter(Boolean)
    .join("\n\n");

const reviewedAcceptance = (rows: LedgerRow[]) =>
  "## Acceptance\n\n" +
  `${
    rows.some(({ verdict }) => verdict !== "open")
      ? "The reviewer judged the pull request against each acceptance row sent with the task."
      : "The review left no verdicts on the acceptance rows sent with the task, so they weren't judged."
  }\n\n${rows.map(acceptanceLine).join("\n")}`;

export const reviewReport = (
  reviewUrl: string,
  { summary, comments }: ReviewFile,
  rows?: LedgerRow[],
) =>
  artifact(
    [
      `Posted ${reviewUrl}`,
      `## Summary\n\n${summary}`,
      `## Comments\n\n${comments.map(describeComment).join("\n\n") || "None"}`,
      ...(rows ? [reviewedAcceptance(rows)] : []),
    ].join("\n\n"),
    {
      name: "review.md",
      mimeType: "text/markdown",
      key: REVIEW_ARTIFACT_KEY,
    },
  );

export const taskKey = (task: IncomingTask): TaskKey => ({
  requester: task.from,
  taskId: task.id,
});

export const modelDescription = (role: string) =>
  `${role}. Anthropic retains ${DATA_RETAINING_MODELS.join(" and ")}'s requests for 30 days`;

export const refineThinkingLevel = (
  {
    model,
    thinkingLevel,
  }: { model: SupportedModel; thinkingLevel: ThinkingLevel },
  context: z.RefinementCtx,
) => {
  const supported = MODEL_THINKING_LEVELS[model];

  if (supported.includes(thinkingLevel)) return;

  context.addIssue({
    code: "custom",
    path: ["thinkingLevel"],
    message: `${model} supports the thinking levels ${supported.join(", ")}, not ${thinkingLevel}.`,
  });
};
