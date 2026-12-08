import { githubAppConnection } from "@agentjam/sdk/github";
import { GITHUB_APP_SLUG } from "../github/constants.js";

export const githubOAuth = githubAppConnection({ slug: GITHUB_APP_SLUG });
