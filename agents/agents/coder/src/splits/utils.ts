import { errorMessage } from "@agentjam/lib-errors";
import path from "node:path";
import type { CiOutcome } from "../github/types.js";
import { PULL_REQUEST_DESCRIPTIONS_DIRECTORY } from "../pi/constants.js";
import { type ManifestEntry, pullRequestsFileSchema } from "../pi/types.js";
import type { BranchPlan } from "../runs/types.js";
import {
  CI_STATUS_DESCRIPTIONS,
  MANIFEST_BASE,
  SPLIT_ID_PATTERN,
} from "./constants.js";
import type {
  PlannedPullRequest,
  PublishedPullRequest,
  PullRequestsInfoFile,
  SplitPullRequest,
} from "./types.js";

export const parseManifest = (text: string) => {
  try {
    return pullRequestsFileSchema.parse(JSON.parse(text)).pullRequests;
  } catch (error) {
    throw new Error(
      `The coding agent's pull request manifest can't be read: ${errorMessage(error)}`,
      { cause: error },
    );
  }
};

/**
 * Expands the manifest pi wrote into the pull requests the host opens, holding it to what the
 * host never takes on trust from the sandbox: every branch is the task's own, every base comes
 * before the entries stacked on it, and every description is read from the descriptions'
 * directory.
 *
 * @param entries The manifest's entries, in the order they merge.
 * @param plan The task's own branch and the base branch it works from.
 * @param maxPullRequests How many pull requests the task may open.
 * @return The pull requests to open, in the manifest's order.
 * @throws If the manifest breaks any of those rules, naming each break.
 */
export const planPullRequests = (
  entries: ManifestEntry[],
  { branch, baseBranch }: Pick<BranchPlan, "branch" | "baseBranch">,
  maxPullRequests: number,
): PlannedPullRequest[] => {
  const ids = entries.map(({ id }) => id);

  const breaks = [
    entries.length > maxPullRequests &&
      `it lists ${entries.length} pull requests, more than the ${maxPullRequests} the task may open`,
    new Set(ids).size !== ids.length && "its ids repeat",
    ...entries.flatMap(
      ({ id, branch: entryBranch, base, descriptionPath }, index) => [
        (!SPLIT_ID_PATTERN.test(id) || entryBranch !== `${branch}-${id}`) &&
          `${id}'s branch isn't ${branch}-<id>`,
        base !== MANIFEST_BASE &&
          !ids.slice(0, index).includes(base) &&
          `${id}'s base isn't an entry listed before it`,
        path.dirname(path.normalize(descriptionPath)) !==
          PULL_REQUEST_DESCRIPTIONS_DIRECTORY &&
          `${id}'s description isn't in ${PULL_REQUEST_DESCRIPTIONS_DIRECTORY}`,
      ],
    ),
  ].filter((flaw): flaw is string => typeof flaw === "string");

  if (breaks.length > 0) {
    throw new Error(
      `The coding agent's pull request manifest can't be opened from: ${breaks.join("; ")}.`,
    );
  }

  return entries.map(({ id, base, title, descriptionPath, rows }) => ({
    id,
    branch: `${branch}-${id}`,
    baseBranch: base === MANIFEST_BASE ? baseBranch : `${branch}-${base}`,
    parent: base === MANIFEST_BASE ? undefined : base,
    title,
    descriptionPath,
    rows,
  }));
};

export const computeStackedAbove = <Entry extends PlannedPullRequest>(
  planned: Entry[],
  id: string,
) =>
  planned.reduce<Entry[]>(
    (above, entry) =>
      entry.parent === id || above.some((other) => other.id === entry.parent)
        ? [...above, entry]
        : above,
    [],
  );

export const constructPullRequestsInfo = (
  repository: string,
  published: PublishedPullRequest[],
): PullRequestsInfoFile => ({
  repository,
  pullRequests: published.map(({ id, number, url, branch, baseBranch }) => ({
    id,
    number,
    url,
    branch,
    baseBranch,
  })),
});

export const constructSplitRecord = ({
  id,
  branch,
  pushedSha,
  number,
  url,
}: PublishedPullRequest): SplitPullRequest => ({
  id,
  branch,
  pushedSha,
  number,
  url,
});

export const splitOutcome = (
  published: PublishedPullRequest[],
  draft: boolean,
) => {
  const listed = published.map(({ number, url, title, baseBranch, parent }) => {
    const stackedOn = published.find(({ id }) => id === parent);

    return `- [#${number}](${url}) ${title}, ${stackedOn ? `stacked on #${stackedOn.number}` : `into ${baseBranch}`}`;
  });

  const unlabeled = published
    .filter(({ labelFailure }) => labelFailure !== undefined)
    .map(({ number, labelFailure }) => `#${number}: ${labelFailure}`);

  return [
    `Opened ${published.length} ${draft ? "draft " : ""}pull requests, in the order they merge:`,
    listed.join("\n"),
    unlabeled.length > 0 &&
      `The labels couldn't be added to every pull request:\n\n${unlabeled.map((line) => `- ${line}`).join("\n")}`,
    "A follow-up that names none of them opens a new pull request, so pass one's number as pullRequest to change it.",
  ]
    .filter(Boolean)
    .join("\n\n");
};

export const describeSplitCi = (
  published: PublishedPullRequest[],
  outcomes: Map<string, CiOutcome>,
) => {
  const statuses = published.map(({ number, pushedSha }) => ({
    number,
    status: outcomes.get(pushedSha)?.status,
  }));

  if (statuses.every(({ status }) => status === "passed")) {
    return "CI passed on every pull request.";
  }

  const listed = statuses.map(
    ({ number, status }) =>
      `- #${number}: ${status === undefined ? "CI monitoring ran out of time before CI ran on it" : CI_STATUS_DESCRIPTIONS[status]}.`,
  );

  return `CI on the pull requests:\n\n${listed.join("\n")}`;
};
