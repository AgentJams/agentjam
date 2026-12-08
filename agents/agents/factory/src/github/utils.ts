import { ISSUE_URL_PATTERN, PULL_REQUEST_URL_PATTERN } from "./constants.js";
import type { IssueReference } from "./types.js";

export const parseIssueUrl = (url: string): IssueReference => {
  const match = ISSUE_URL_PATTERN.exec(url);

  if (match === null) {
    throw new Error(`"${url}" isn't a GitHub issue's link`);
  }

  return { repository: match[1]!, number: Number(match[2]) };
};

export const parsePullRequestUrl = (url: string): IssueReference => {
  const match = PULL_REQUEST_URL_PATTERN.exec(url);

  if (match === null) {
    throw new Error(`"${url}" isn't a GitHub pull request's link`);
  }

  return { repository: match[1]!, number: Number(match[2]) };
};

export const issueKey = ({ repository, number }: IssueReference) =>
  `${repository}#${number}`;

export const parseIssueKey = (key: string): IssueReference => {
  const [repository, number] = key.split("#");

  if (!repository || !number || !/^\d+$/.test(number)) {
    throw new Error(`"${key}" doesn't name a GitHub issue`);
  }

  return { repository, number: Number(number) };
};
