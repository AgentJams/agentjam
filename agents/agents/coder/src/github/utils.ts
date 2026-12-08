import { HUNK_HEADER_PATTERN, ISSUE_URL_PATTERN } from "./constants.js";
import type {
  CiProgress,
  FeedbackComment,
  GitHubUser,
  GraphQLComment,
  RepositoryRef,
} from "./types.js";

export const feedbackComment = (
  { id, body, author }: Pick<GraphQLComment, "id" | "body" | "author">,
  createdAt: string,
): FeedbackComment => ({
  id,
  body,
  createdAt,
  author: author?.login ?? "ghost",
  isBot: author?.__typename === "Bot",
});

export const parseRepository = (fullName: string): RepositoryRef => {
  const [owner = "", name = ""] = fullName.split("/");

  return { owner, name };
};

export const formatRepository = ({ owner, name }: RepositoryRef) =>
  `${owner}/${name}`;

export const isInaccessible = (error: unknown) =>
  error instanceof Error &&
  "status" in error &&
  (error.status === 403 || error.status === 404);

export const isUnprocessable = (error: unknown) =>
  error instanceof Error && "status" in error && error.status === 422;

export const commentableLines = (patch: string) => {
  const lines = new Set<number>();
  let nextLine = 0;

  for (const diffLine of patch.split("\n")) {
    const hunkStart = HUNK_HEADER_PATTERN.exec(diffLine)?.[1];

    if (hunkStart !== undefined) {
      nextLine = Number(hunkStart);
    } else if (diffLine.startsWith("+") || diffLine.startsWith(" ")) {
      lines.add(nextLine++);
    }
  }

  return lines;
};

export const issueReference = (url: string) => {
  const [, repository, number] = ISSUE_URL_PATTERN.exec(url) ?? [];

  return repository && number ? `${repository}#${number}` : url;
};

export const noreplyEmail = ({ id, login }: GitHubUser) =>
  `${id}+${login}@users.noreply.github.com`;

export const gitAuthHeader = (token: string) =>
  `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;

export const describeCiProgress = (
  { finished, total, failedWorkflows }: CiProgress,
  commit: string,
) => {
  const running = total - finished;

  return failedWorkflows.length === 0
    ? `CI on ${commit}: ${finished} of ${total} workflows done`
    : `${failedWorkflows.join(", ")} failed on ${commit}; waiting for ${running} other ${running === 1 ? "workflow" : "workflows"} to finish`;
};
