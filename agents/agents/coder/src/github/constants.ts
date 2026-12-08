export const GITHUB_APP_NAME = "AgentJam Coder";

export const GITHUB_APP_SLUG = process.env.GITHUB_APP_SLUG || "agentjam-coder";

export const GITHUB_USER_AGENT = "agentjam-coder";

export const MAX_ACCESS_REQUESTS = 3;

export const ACCESS_REPLY_TIMEOUT_MS = 15 * 60 * 1000;

export const CI_POLL_INTERVAL_MS = 30 * 1000;

export const CI_START_GRACE_MS = 2 * 60 * 1000;

export const CI_TIMEOUT_MS = 30 * 60 * 1000;

export const CI_MONITOR_TIMEOUT_MS = 90 * 60 * 1000;

export const PASSING_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

export const PUSHING_PERMISSIONS = new Set(["admin", "write"]);

export const REPOSITORY_PATTERN = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

export const PULL_REQUEST_OPENED_TRIGGER_NAME = "pull_request_opened";

export const GITHUB_WEBHOOK_PATH = "/github/webhooks";

export const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";

export const GITHUB_ACCESS_TOKEN_URL =
  "https://github.com/login/oauth/access_token";

export const PULL_REQUEST_POLL_INTERVAL_MINUTES = 5;

export const REVIEW_STATE_QUERY = `
  query ReviewState($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        state
        reviewThreads(first: 100) {
          nodes {
            id
            path
            line
            isResolved
            isOutdated
            comments(first: 50) {
              nodes { id body createdAt state author { login __typename } }
            }
          }
        }
        reviews(last: 50) {
          nodes { id body state submittedAt author { login __typename } }
        }
      }
    }
  }
`;

export const REPLY_TO_THREAD_MUTATION = `
  mutation ReplyToThread($threadId: ID!, $body: String!) {
    addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
      comment { id }
    }
  }
`;

export const RESOLVE_THREAD_MUTATION = `
  mutation ResolveThread($threadId: ID!) {
    resolveReviewThread(input: { threadId: $threadId }) {
      thread { id }
    }
  }
`;

export const HUNK_HEADER_PATTERN = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

export const ISSUE_URL_PATTERN =
  /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/issues\/(\d+)\/?$/;
