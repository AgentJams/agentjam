import { artifact } from "@agentjam/sdk";
import type { Deploy } from "../investigation/types.js";
import { DEPLOYS_REPORT_KEY, DEPLOYS_REPORT_NAME } from "./constants.js";
import type {
  DeployWatch,
  DeployWatchInput,
  ErrorCount,
  JudgedDeploy,
} from "./types.js";

export const deploysReport = (text: string) =>
  artifact(text, {
    name: DEPLOYS_REPORT_NAME,
    mimeType: "text/markdown",
    key: DEPLOYS_REPORT_KEY,
  });

export const describeDeploy = ({ version, environment }: Deploy) =>
  environment === undefined ? version : `${version} to ${environment}`;

export const shownCount = (count: ErrorCount | undefined) =>
  // INVARIANT: a count that stopped before the whole range is a lower bound, so it is shown as one.
  count === undefined
    ? "not counted"
    : `${count.complete ? "" : "at least "}${count.count}`;

export const isRegression = (
  before: ErrorCount,
  after: ErrorCount,
  { regressionFactor, minErrors }: DeployWatchInput,
) =>
  // INVARIANT: no errors before a deploy counts as one, so a quiet service's first few errors after
  // a deploy are a regression only once there are `minErrors` of them.
  after.count >= minErrors &&
  after.count >= regressionFactor * Math.max(before.count, 1);

const row = ({ deploy, verdict, before, after, note }: JudgedDeploy) =>
  `| ${describeDeploy(deploy)} | ${deploy.deployedAt.toISOString()} | ${shownCount(before)} | ` +
  `${shownCount(after)} | ${verdict} | ${note} |`;

export const deploysMarkdown = (
  repository: string,
  { deploysFrom, errorsFrom }: DeployWatch,
  judged: JudgedDeploy[],
  notes: string[],
) =>
  [
    `# Deploy watch: ${repository}`,
    `Deploys are read from ${deploysFrom}, and errors are counted from ${errorsFrom}.`,
    ...notes,
    ...(judged.length === 0
      ? []
      : [
          [
            "| Deploy | At | Errors before | Errors after | Verdict | Note |",
            "| --- | --- | --- | --- | --- | --- |",
            ...judged.map(row),
          ].join("\n"),
        ]),
  ].join("\n\n") + "\n";
