import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type {
  CredentialSource,
  OAuthConnection,
  OAuthPresetOptions,
} from "../connections.js";
import { AgentJamError } from "../errors.js";
import type { EventSource, SourceEvent } from "../events.js";
import { maxEventKeyLength, readSourceRequest } from "../events.js";
import { constructEventSchema } from "../inputs.js";
import type { Watermark } from "../polling.js";
import {
  constructIntervalProperty,
  pollSchedule,
  truncateSummary,
} from "../polling.js";
import type { OAuthProfile } from "../providers.js";
import { constructStandardProfile } from "../providers.js";
import type {
  JsonObject,
  Trigger,
  TriggerEvent,
  TriggerSchedule,
} from "../types.js";
import type { WatermarkStore } from "../watermarks.js";
import { MemoryWatermarkStore } from "../watermarks.js";
import type { GitHubRepository } from "./githubApi.js";
import {
  getRepository,
  repositoryProperty,
  requestGitHub,
} from "./githubApi.js";
import { constructEventTriggers, readEventDelivery } from "./githubEvents.js";
import { constructOAuthPreset } from "./presets.js";

const githubIcon = `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>`;

export { readGitHubEvent } from "./githubEvents.js";
export type { GitHubEventData, GitHubEventName } from "./githubEvents.js";

/** Options for `githubTriggers()`. */
export type GitHubEventsOptions = {
  /** Where polls keep each schedule's progress. Defaults to a `MemoryWatermarkStore`, which forgets it on exit. */
  watermarks?: WatermarkStore;
  /** How often a schedule that doesn't set `pollIntervalMinutes` polls GitHub. Defaults to 2. */
  pollIntervalMinutes?: number;
  /** Handles a failed poll, which is tried again at the next interval. Defaults to `console.error`. */
  onError?: (error: unknown) => void;
};

/** Options for `githubAppConnection()`. */
export type GitHubAppConnectionOptions = OAuthPresetOptions & {
  /** The app's slug, as its public page URL shows it. */
  slug: string;
};

/** Options for `githubWebhooks()`. */
export type GitHubWebhooksOptions = {
  /** The secret of the GitHub App's or repository's webhook, which signs each delivery. */
  secret: string;
};

/** A pull request, as the `task.event.data` of a `pull_request_opened` run. */
export type GitHubPullRequestData = {
  /** The repository, as `owner/name`. */
  repository: string;
  repositoryId: number;
  number: number;
  title: string;
  url: string;
  /** The login of the pull request's author, unless their account was deleted. */
  author: string | null;
  draft: boolean;
  /** Whether the pull request's branch lives in a fork, or in a fork that was deleted. */
  fork: boolean;
  baseBranch: string;
  headBranch: string;
  headSha: string;
};

/** A merged pull request, as the `task.event.data` of a `pull_request_merged` run. */
export type GitHubMergedPullRequestData = GitHubPullRequestData & {
  mergedAt: string;
  mergeCommitSha: string | null;
};

/** What an issue event changed: the login of the user it assigned the issue to, or the label it added. */
export type GitHubIssueChange =
  | { action: "assigned"; assignee: string }
  | { action: "labeled"; label: string };

/** An issue assigned to the schedule's user or labeled with its label, as the `task.event.data` of an `issue_assigned` run. */
export type GitHubIssueAssignedData = {
  /** The repository, as `owner/name`. */
  repository: string;
  repositoryId: number;
  number: number;
  title: string;
  url: string;
} & GitHubIssueChange;

/** @internal Checks the data of a `pull_request_opened` event. */
export const githubPullRequestSchema = z.object({
  repository: z.string(),
  repositoryId: z.number(),
  number: z.number(),
  title: z.string(),
  url: z.string(),
  author: z.string().nullable(),
  draft: z.boolean(),
  fork: z.boolean(),
  baseBranch: z.string(),
  headBranch: z.string(),
  headSha: z.string(),
});

/** @internal Checks the data of a `pull_request_merged` event. */
export const githubMergedPullRequestSchema = githubPullRequestSchema.extend({
  mergedAt: z.string(),
  mergeCommitSha: z.string().nullable(),
});

/** @internal Checks the data of an `issue_assigned` event. */
export const githubIssueAssignedSchema = z.intersection(
  z.object({
    repository: z.string(),
    repositoryId: z.number(),
    number: z.number(),
    title: z.string(),
    url: z.string(),
  }),
  z.discriminatedUnion("action", [
    z.object({ action: z.literal("assigned"), assignee: z.string() }),
    z.object({ action: z.literal("labeled"), label: z.string() }),
  ]),
);

/** How to run the flow of a GitHub OAuth app, whose broader scopes imply narrower ones, such as `repo` implying `public_repo`. */
export const githubProfile: OAuthProfile = {
  ...constructStandardProfile({
    authorize: "https://github.com/login/oauth/authorize",
    token: "https://github.com/login/oauth/access_token",
  }),
  impliedScopes: {
    repo: [
      "repo:status",
      "repo_deployment",
      "public_repo",
      "repo:invite",
      "security_events",
    ],
    "admin:repo_hook": ["write:repo_hook", "read:repo_hook"],
    "write:repo_hook": ["read:repo_hook"],
    "admin:org": ["write:org", "read:org"],
    "write:org": ["read:org"],
    "admin:public_key": ["write:public_key", "read:public_key"],
    "write:public_key": ["read:public_key"],
    user: ["read:user", "user:email", "user:follow"],
    project: ["read:project"],
    "write:packages": ["read:packages"],
    "admin:gpg_key": ["write:gpg_key", "read:gpg_key"],
    "write:gpg_key": ["read:gpg_key"],
  },
  lostGrantErrors: ["invalid_grant", "bad_refresh_token"],
  revokeTokens: async ({ accessToken }, { clientId, clientSecret }) => {
    const response = await fetch(
      `https://api.github.com/applications/${encodeURIComponent(clientId)}/grant`,
      {
        method: "DELETE",
        headers: {
          authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
          accept: "application/vnd.github+json",
          "content-type": "application/json",
          "x-github-api-version": "2022-11-28",
        },
        body: JSON.stringify({ access_token: accessToken }),
      },
    );
    if (!response.ok) {
      throw new AgentJamError(
        `The provider refused to revoke the github grant (status ${response.status})`,
      );
    }
  },
  constructAccessUrl: ({ clientId }) =>
    `https://github.com/settings/connections/applications/${encodeURIComponent(clientId)}`,
};

/**
 * Builds the profile of the GitHub App with `slug`, whose link opens the app's installation page so the human picks
 * repositories and authorizes in one visit. The app needs "Request user authorization (OAuth) during installation" enabled.
 *
 * @param slug The app's slug, as its public page URL shows it.
 * @returns The app's profile.
 */
export const constructGitHubAppProfile = (slug: string): OAuthProfile => {
  const installation = `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`;

  return {
    ...githubProfile,
    endpoints: { ...githubProfile.endpoints, authorize: installation },
    // WARNING: GitHub's installation page drops PKCE challenges, so the code exchange can't send a verifier.
    pkce: false,
    impliedScopes: {},
    constructAccessUrl: () => installation,
  };
};

/**
 * Connects a skill to a human's GitHub account through an OAuth app. The client settings left out are read from
 * `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and `GITHUB_REDIRECT_URI`.
 *
 * @param options The scopes to request, such as `repo`.
 * @returns A connection to list in a skill's `connections`.
 * @throws {AgentJamError} If a client setting is neither passed nor set in the environment.
 */
export const githubConnection = (
  options: OAuthPresetOptions & { scopes: string[] },
): OAuthConnection<"default"> =>
  constructOAuthPreset(
    {
      provider: "github",
      profile: githubProfile,
      prefix: "GITHUB",
      label: "GitHub",
      icon: githubIcon,
    },
    options,
  );

/**
 * Connects a skill to a human's GitHub account through the GitHub App with `slug`, whose permissions decide what it
 * reaches, so it takes no scopes. The client settings left out are read from `GITHUB_APP_CLIENT_ID`,
 * `GITHUB_APP_CLIENT_SECRET` and `GITHUB_APP_REDIRECT_URI`.
 *
 * @param options The app's slug.
 * @returns A connection to list in a skill's `connections`.
 * @throws {AgentJamError} If a client setting is neither passed nor set in the environment.
 */
export const githubAppConnection = ({
  slug,
  ...options
}: GitHubAppConnectionOptions): OAuthConnection<"default"> =>
  constructOAuthPreset(
    {
      provider: "github-app",
      profile: constructGitHubAppProfile(slug),
      prefix: "GITHUB_APP",
      label: "GitHub",
      icon: githubIcon,
    },
    { ...options, scopes: [] },
  );

type GitHubPullRequest = {
  number: number;
  title: string;
  html_url: string;
  draft?: boolean;
  user: { login: string } | null;
  created_at: string;
  merged_at: string | null;
  merge_commit_sha: string | null;
  head: { ref: string; sha: string; repo: { id: number } | null };
  base: { ref: string };
};

type MergedPullRequest = GitHubPullRequest & { merged_at: string };

type GitHubIssueEvent = {
  id: number;
  event: string;
  created_at: string;
  issue?: {
    number: number;
    title: string;
    html_url: string;
    pull_request?: unknown;
  };
  assignee?: { login: string } | null;
  label?: { name: string };
};

type PullRequestDelivery = {
  action?: string;
  repository?: GitHubRepository;
  pull_request?: GitHubPullRequest;
};

type Page<Item> = { items: Item[]; etag: string | null };

type ListWatermark = { since: string; etag: string | null };

type IssueWatermark = ListWatermark & { cursor: number };

type PollConfig = { repository: string; pollIntervalMinutes?: number };

type OpenedConfig = PollConfig & {
  includeDrafts?: boolean;
  includeForks?: boolean;
};

type MergedConfig = PollConfig & { branch?: string };

type AssignedConfig = PollConfig & { assignee?: string; label?: string };

type Polling = Required<GitHubEventsOptions> & {
  connection: CredentialSource;
};

const pullRequestsPageSize = 50;

const issueEventsPageSize = 100;

const maxIssueEventPages = 10;

const isSigned = (secret: string, headers: Headers, body: string) => {
  const digest = createHmac("sha256", secret).update(body).digest("hex");
  const expected = Buffer.from(`sha256=${digest}`);
  const signature = Buffer.from(headers.get("x-hub-signature-256") ?? "");

  return (
    signature.length === expected.length && timingSafeEqual(signature, expected)
  );
};

/** Lists a page of `path`, or resolves to undefined when GitHub says it hasn't changed since `etag`, which costs no rate limit. */
const listPage = async <Item>(
  token: string,
  path: string,
  etag: string | null,
): Promise<Page<Item> | undefined> => {
  const response = await requestGitHub(token, path, etag ?? undefined);
  if (response.status === 304) return undefined;

  return {
    items: (await response.json()) as Item[],
    etag: response.headers.get("etag"),
  };
};

const isLater = (time: string, since: string) =>
  Date.parse(time) > Date.parse(since);

const compareTimes = (first: string, second: string) =>
  Date.parse(first) - Date.parse(second);

const isMerged = (
  pullRequest: GitHubPullRequest,
): pullRequest is MergedPullRequest => pullRequest.merged_at !== null;

const isMatch = (
  value: string | undefined,
  wanted: string | undefined,
): value is string =>
  wanted !== undefined && value?.toLowerCase() === wanted.toLowerCase();

const constructPullRequestData = (
  repository: GitHubRepository,
  pullRequest: GitHubPullRequest,
): GitHubPullRequestData => ({
  repository: repository.full_name,
  repositoryId: repository.id,
  number: pullRequest.number,
  title: pullRequest.title,
  url: pullRequest.html_url,
  author: pullRequest.user?.login ?? null,
  draft: pullRequest.draft ?? false,
  fork: pullRequest.head.repo?.id !== repository.id,
  baseBranch: pullRequest.base.ref,
  headBranch: pullRequest.head.ref,
  headSha: pullRequest.head.sha,
});

// Invariant: the id leaves out whether the pull request was a draft, so a draft that ran when it opened doesn't run again once it's ready.
const constructOpenedEvent = (data: GitHubPullRequestData): TriggerEvent => ({
  id: `github:${data.repositoryId}#${data.number}`,
  summary: truncateSummary(
    `Pull request #${data.number} opened in ${data.repository}: ${data.title}`,
  ),
  data,
});

const constructMergedEvent = (
  repository: GitHubRepository,
  pullRequest: MergedPullRequest,
): TriggerEvent => {
  const data: GitHubMergedPullRequestData = {
    ...constructPullRequestData(repository, pullRequest),
    mergedAt: pullRequest.merged_at,
    mergeCommitSha: pullRequest.merge_commit_sha,
  };

  return {
    id: `github:${data.repositoryId}#${data.number}:merged`,
    summary: truncateSummary(
      `Pull request #${data.number} merged into ${data.baseBranch} in ${data.repository}: ${data.title}`,
    ),
    data,
  };
};

const readIssueChange = (
  { event, assignee, label }: GitHubIssueEvent,
  config: AssignedConfig,
): GitHubIssueChange | undefined => {
  const login = assignee?.login;
  const name = label?.name;
  if (event === "assigned" && isMatch(login, config.assignee)) {
    return { action: "assigned", assignee: login };
  }

  if (event === "labeled" && isMatch(name, config.label)) {
    return { action: "labeled", label: name };
  }

  return undefined;
};

const readAssignment = (
  repository: GitHubRepository,
  issueEvent: GitHubIssueEvent,
  config: AssignedConfig,
): TriggerEvent | undefined => {
  const { issue } = issueEvent;
  const change = readIssueChange(issueEvent, config);
  if (!issue || issue.pull_request !== undefined || !change) return undefined;

  const data: GitHubIssueAssignedData = {
    repository: repository.full_name,
    repositoryId: repository.id,
    number: issue.number,
    title: issue.title,
    url: issue.html_url,
    ...change,
  };

  const action =
    change.action === "assigned"
      ? `assigned to ${change.assignee}`
      : `labeled ${change.label}`;

  return {
    id: `github:${repository.id}#${issue.number}@${issueEvent.id}`,
    summary: truncateSummary(
      `Issue #${issue.number} in ${repository.full_name} ${action}: ${issue.title}`,
    ),
    data,
  };
};

const constructOpenedKey = (
  repositoryId: number,
  { draft, fork }: Pick<GitHubPullRequestData, "draft" | "fork">,
) =>
  `github:${repositoryId}:${fork ? "fork_" : ""}${draft ? "draft_" : ""}pull_request_opened`;

const constructMergedKey = (repositoryId: number, branch: string) =>
  `github:${repositoryId}:pull_request_merged:${branch}`;

const readDelivery = ({
  action,
  repository,
  pull_request: pullRequest,
}: PullRequestDelivery): SourceEvent[] => {
  if (!repository || !pullRequest) return [];

  const data = constructPullRequestData(repository, pullRequest);
  const isOpened =
    action === "opened" || (action === "ready_for_review" && !data.draft);

  if (isOpened) {
    const eventKeys = [constructOpenedKey(repository.id, data)];

    return [{ type: "event", eventKeys, event: constructOpenedEvent(data) }];
  }

  if (action !== "closed" || !isMerged(pullRequest)) return [];

  const mergedKey = constructMergedKey(repository.id, data.baseBranch);
  if (mergedKey.length > maxEventKeyLength) return [];

  return [
    {
      type: "event",
      eventKeys: [mergedKey],
      event: constructMergedEvent(repository, pullRequest),
    },
  ];
};

/**
 * Reads the webhook deliveries of a GitHub App or repository, for `agent.receiveEvents()` at the webhook's URL. It
 * verifies each delivery's `X-Hub-Signature-256` in constant time, and reads every event under the keys the event
 * triggers of `githubTriggers()` subscribe to, plus opened, ready for review and merged pull requests with the same ids their polls fire.
 *
 * @param options The webhook's secret.
 * @returns An event source for GitHub's deliveries.
 */
export const githubWebhooks = ({
  secret,
}: GitHubWebhooksOptions): EventSource => ({
  receive: async (request) => {
    const { headers, body } = await readSourceRequest(request);
    if (!isSigned(secret, headers, body)) {
      return {
        response: { status: 401, body: "Invalid GitHub signature" },
        events: [],
      };
    }

    const name = headers.get("x-github-event") ?? "";
    const deliveryId = headers.get("x-github-delivery");
    const payload = JSON.parse(body) as JsonObject;

    return {
      response: { status: 200 },
      events: [
        ...(name === "pull_request" ? readDelivery(payload) : []),
        ...(deliveryId === null
          ? []
          : readEventDelivery(name, deliveryId, payload)),
      ],
    };
  },
});

const constructPollOptions = (
  schedule: TriggerSchedule,
  { watermarks, pollIntervalMinutes, onError }: Polling,
) => ({
  schedule,
  watermarks,
  intervalMinutes:
    (schedule.config as PollConfig).pollIntervalMinutes ?? pollIntervalMinutes,
  onError,
});

const watchOpened =
  (polling: Polling): Trigger["onScheduleActive"] =>
  async (schedule, { credentials, fire }) => {
    const config = schedule.config as OpenedConfig;
    const { includeDrafts = false, includeForks = false } = config;
    const repository = await getRepository(
      await credentials(polling.connection),
      config.repository,
    );

    const isWatched = ({ draft, fork }: GitHubPullRequestData) =>
      (includeDrafts || !draft) && (includeForks || !fork);

    const poll = async (watermark: Watermark<ListWatermark>) => {
      const { since, etag } = watermark.current;
      const page = await listPage<GitHubPullRequest>(
        await credentials(polling.connection),
        `/repos/${repository.full_name}/pulls?state=open&sort=created&direction=desc&per_page=${pullRequestsPageSize}`,
        etag,
      );

      if (!page) return;

      const opened = page.items
        .filter(({ created_at: createdAt }) => isLater(createdAt, since))
        .map((pullRequest) => ({
          createdAt: pullRequest.created_at,
          data: constructPullRequestData(repository, pullRequest),
        }))
        .filter(({ data }) => isWatched(data))
        .toSorted((first, second) =>
          compareTimes(first.createdAt, second.createdAt),
        );

      for (const { createdAt, data } of opened) {
        await fire(constructOpenedEvent(data));
        await watermark.advance({ since: createdAt });
      }

      await watermark.advance({ etag: page.etag });
    };

    const eventKeys = [false, ...(includeForks ? [true] : [])].flatMap((fork) =>
      [false, ...(includeDrafts ? [true] : [])].map((draft) =>
        constructOpenedKey(repository.id, { draft, fork }),
      ),
    );

    const activation = await pollSchedule<ListWatermark>({
      ...constructPollOptions(schedule, polling),
      initial: { since: new Date().toISOString(), etag: null },
      target: `${repository.full_name} for opened pull requests`,
      poll,
    });

    return { eventKeys, ...activation };
  };

const watchMerged =
  (polling: Polling): Trigger["onScheduleActive"] =>
  async (schedule, { credentials, fire }) => {
    const config = schedule.config as MergedConfig;
    const repository = await getRepository(
      await credentials(polling.connection),
      config.repository,
    );

    const branch = config.branch ?? repository.default_branch;
    const query = new URLSearchParams({
      state: "closed",
      base: branch,
      sort: "updated",
      direction: "desc",
      per_page: String(pullRequestsPageSize),
    });

    const poll = async (watermark: Watermark<ListWatermark>) => {
      const { since, etag } = watermark.current;
      const page = await listPage<GitHubPullRequest>(
        await credentials(polling.connection),
        `/repos/${repository.full_name}/pulls?${query.toString()}`,
        etag,
      );

      if (!page) return;

      const merged = page.items
        .filter(isMerged)
        .filter(({ merged_at: mergedAt }) => isLater(mergedAt, since))
        .toSorted((first, second) =>
          compareTimes(first.merged_at, second.merged_at),
        );

      for (const pullRequest of merged) {
        await fire(constructMergedEvent(repository, pullRequest));
        await watermark.advance({ since: pullRequest.merged_at });
      }

      await watermark.advance({ etag: page.etag });
    };

    const activation = await pollSchedule<ListWatermark>({
      ...constructPollOptions(schedule, polling),
      initial: { since: new Date().toISOString(), etag: null },
      target: `${repository.full_name} for pull requests merged into ${branch}`,
      poll,
    });

    return {
      eventKeys: [constructMergedKey(repository.id, branch)],
      ...activation,
    };
  };

/** Lists the issue events newer than `cursor`, oldest first, paging back to it, or only the newest page for a new watch. */
const listIssueEvents = async (
  token: string,
  repository: string,
  { cursor, etag }: IssueWatermark,
) => {
  const events: GitHubIssueEvent[] = [];
  let firstEtag: string | null = null;

  for (let page = 1; page <= maxIssueEventPages; page++) {
    const answer = await listPage<GitHubIssueEvent>(
      token,
      `/repos/${repository}/issues/events?per_page=${issueEventsPageSize}&page=${page}`,
      page === 1 ? etag : null,
    );

    if (!answer) return undefined;

    if (page === 1) firstEtag = answer.etag;
    events.push(...answer.items);

    const isLastPage = answer.items.length < issueEventsPageSize;
    const reachedCursor = answer.items.some(({ id }) => id <= cursor);
    if (cursor === 0 || isLastPage || reachedCursor) break;
  }

  return {
    etag: firstEtag,
    events: events
      .filter(({ id }) => id > cursor)
      .toSorted((first, second) => first.id - second.id),
  };
};

const watchAssigned =
  (polling: Polling): Trigger["onScheduleActive"] =>
  async (schedule, { credentials, fire }) => {
    const config = schedule.config as AssignedConfig;
    if (config.assignee === undefined && config.label === undefined) {
      throw new AgentJamError(
        "An issue_assigned schedule needs an assignee, a label or both to watch for",
      );
    }

    const repository = await getRepository(
      await credentials(polling.connection),
      config.repository,
    );

    const poll = async (watermark: Watermark<IssueWatermark>) => {
      const { since, cursor } = watermark.current;
      const listed = await listIssueEvents(
        await credentials(polling.connection),
        repository.full_name,
        watermark.current,
      );

      if (!listed) return;

      for (const issueEvent of listed.events) {
        const assignment = isLater(issueEvent.created_at, since)
          ? readAssignment(repository, issueEvent, config)
          : undefined;

        if (!assignment) continue;

        await fire(assignment);
        await watermark.advance({ cursor: issueEvent.id });
      }

      await watermark.advance({
        cursor: listed.events.at(-1)?.id ?? cursor,
        etag: listed.etag,
      });
    };

    return pollSchedule<IssueWatermark>({
      ...constructPollOptions(schedule, polling),
      initial: { since: new Date().toISOString(), etag: null, cursor: 0 },
      target: `${repository.full_name} for assigned issues`,
      poll,
    });
  };

/**
 * Triggers that run a schedule on GitHub activity, for a skill whose connections include `connection`. The polling
 * triggers check with the schedule's token from where `watermarks` says they left off, while the event trigger named
 * after each GitHub webhook event, such as `issue_comment`, runs on the deliveries `githubWebhooks()` reads.
 *
 * @param connection The skill's GitHub connection, such as one for a GitHub App.
 * @param options Where polls keep their progress, and how often they run.
 * @returns The `pull_request_opened`, `pull_request_merged` and `issue_assigned` triggers, and one per webhook event, for a skill's `triggers`.
 */
export const githubTriggers = (
  connection: CredentialSource,
  {
    watermarks = new MemoryWatermarkStore(),
    pollIntervalMinutes = 2,
    onError = console.error,
  }: GitHubEventsOptions = {},
) => {
  const polling = { connection, watermarks, pollIntervalMinutes, onError };

  return {
    ...constructEventTriggers(connection),
    /** A pull request opened in `config.repository`, or a draft marked ready for review, from its own branches unless `includeForks` is set. */
    pull_request_opened: {
      description:
        "A pull request is opened in a GitHub repository, or a draft is marked ready for review",
      config: {
        type: "object",
        properties: {
          repository: repositoryProperty,
          includeDrafts: {
            type: "boolean",
            description:
              "Whether to run when a draft is opened, rather than once it's marked ready for review",
          },
          includeForks: {
            type: "boolean",
            description: "Whether to also run on pull requests from forks",
          },
          pollIntervalMinutes: constructIntervalProperty(
            "opened pull requests a webhook missed",
          ),
        },
        required: ["repository"],
      },
      event: constructEventSchema<GitHubPullRequestData>(
        githubPullRequestSchema,
      ),
      onScheduleActive: watchOpened(polling),
    },
    /** A pull request merged into the default branch of `config.repository`, or into `config.branch`. */
    pull_request_merged: {
      description:
        "A pull request is merged into a GitHub repository's default branch, or into another branch",
      config: {
        type: "object",
        properties: {
          repository: repositoryProperty,
          branch: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description:
              "The branch to watch merges into. Defaults to the repository's default branch",
          },
          pollIntervalMinutes: constructIntervalProperty(
            "merged pull requests a webhook missed",
          ),
        },
        required: ["repository"],
      },
      event: constructEventSchema<GitHubMergedPullRequestData>(
        githubMergedPullRequestSchema,
      ),
      onScheduleActive: watchMerged(polling),
    },
    /** An issue in `config.repository` assigned to `config.assignee` or labeled `config.label`, leaving out pull requests. */
    issue_assigned: {
      description:
        "An issue in a GitHub repository is assigned to a user or labeled with a label",
      config: {
        type: "object",
        properties: {
          repository: repositoryProperty,
          assignee: {
            type: "string",
            minLength: 1,
            description:
              "Runs when an issue is assigned to this GitHub user, such as a bot account",
          },
          label: {
            type: "string",
            minLength: 1,
            description: "Runs when this label is added to an issue",
          },
          pollIntervalMinutes: constructIntervalProperty("assigned issues"),
        },
        required: ["repository"],
        anyOf: [{ required: ["assignee"] }, { required: ["label"] }],
      },
      event: constructEventSchema<GitHubIssueAssignedData>(
        githubIssueAssignedSchema,
      ),
      onScheduleActive: watchAssigned(polling),
    },
  } satisfies Record<string, Trigger>;
};
