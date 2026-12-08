import { githubConnection } from "@agentjam/sdk/github";
import { GITHUB_SCOPES } from "../auth/constants.js";

export const githubOAuth = githubConnection({
  scopes: GITHUB_SCOPES,
  revokeOnEnd: true,
});
