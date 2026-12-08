import { AgentJamError } from "../errors.js";
import type { JsonSchema } from "../types.js";

/** @internal A repository, as GitHub's API answers with it. */
export type GitHubRepository = {
  id: number;
  full_name: string;
  default_branch: string;
};

/** @internal The origin of GitHub's REST API. */
export const githubApi = "https://api.github.com";

/** @internal Describes a config's `repository` property. */
export const repositoryProperty: JsonSchema = {
  type: "string",
  pattern: "^[\\w.-]+/[\\w.-]+$",
  description: "The GitHub repository to watch, as owner/name",
};

/** @internal Sends a GET for `path`, or a full URL under the API, with `token`, whatever GitHub answers. */
export const fetchGitHub = (token: string, path: string, etag?: string) =>
  fetch(new URL(path, githubApi), {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
      ...(etag && { "if-none-match": etag }),
    },
  });

/** @internal Describes GitHub's refusal to answer the request for `path`. */
export const constructGitHubError = async (response: Response, path: string) =>
  new AgentJamError(
    `GitHub answered ${response.status} for ${path}: ${await response.text()}`,
  );

/** @internal Sends a GET for `path`, resolving to GitHub's answer once it's a success or a 304. */
export const requestGitHub = async (
  token: string,
  path: string,
  etag?: string,
) => {
  const response = await fetchGitHub(token, path, etag);
  if (response.ok || response.status === 304) return response;

  throw await constructGitHubError(response, path);
};

/** @internal Reads `repository` with `token`, which proves the schedule's human can see it. */
export const getRepository = async (token: string, repository: string) => {
  try {
    const response = await requestGitHub(token, `/repos/${repository}`);

    return (await response.json()) as GitHubRepository;
  } catch (error) {
    throw new AgentJamError(
      `The schedule's GitHub account can't read ${repository}, so it can't be watched`,
      { cause: error },
    );
  }
};
