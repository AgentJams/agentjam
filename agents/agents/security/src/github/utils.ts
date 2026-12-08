import { truncate } from "@agentjam/lib-utils";
import { MAX_PATCH_CHARS } from "./constants.js";
import type { ChangedFile, GitHubPullRequestFile } from "./types.js";

export const toChangedFile = ({
  filename,
  status,
  additions,
  deletions,
  patch,
}: GitHubPullRequestFile): ChangedFile => ({
  path: filename,
  status,
  additions,
  deletions,
  patch: truncate(patch ?? "", MAX_PATCH_CHARS),
});
