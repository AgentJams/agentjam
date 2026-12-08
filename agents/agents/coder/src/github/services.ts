import {
  AgentNotFoundError,
  MessageFailedError,
  MessagesNotAcceptedError,
  TimeoutError,
  type IncomingTask,
  type JsonObject,
  type JsonTrigger,
} from "@agentjam/sdk";
import {
  githubTriggers,
  type GitHubPullRequestData,
} from "@agentjam/sdk/github";
import { Octokit } from "@octokit/rest";
import { setTimeout as sleep } from "node:timers/promises";
import { githubOAuth } from "../connections/constants.js";
import { WatermarkCommands } from "../watermarks/commands.js";
import {
  ACCESS_REPLY_TIMEOUT_MS,
  CI_POLL_INTERVAL_MS,
  CI_START_GRACE_MS,
  GITHUB_ACCESS_TOKEN_URL,
  GITHUB_APP_NAME,
  GITHUB_APP_SLUG,
  GITHUB_AUTHORIZE_URL,
  GITHUB_USER_AGENT,
  MAX_ACCESS_REQUESTS,
  PASSING_CONCLUSIONS,
  PULL_REQUEST_POLL_INTERVAL_MINUTES,
  PUSHING_PERMISSIONS,
  REPLY_TO_THREAD_MUTATION,
  RESOLVE_THREAD_MUTATION,
  REVIEW_STATE_QUERY,
} from "./constants.js";
import {
  type AccessibleRepository,
  type ChangedLines,
  type CiFailure,
  type CiOutcome,
  type CiStatus,
  type CiWatch,
  type FailedJob,
  type GitHubAccessTokenResponse,
  type GitHubUser,
  type GraphQLReviewState,
  type Issue,
  type NewPullRequest,
  type NewReview,
  type OpenedPullRequest,
  type PullRequestInfo,
  type RepositoryAccess,
  type RepositoryPermission,
  type RepositoryRef,
  type ReviewState,
  type WorkflowRun,
} from "./types.js";
import {
  commentableLines,
  feedbackComment,
  formatRepository,
  isInaccessible,
} from "./utils.js";

class Services {
  private readonly triggers = githubTriggers(githubOAuth, {
    watermarks: WatermarkCommands,
    pollIntervalMinutes: PULL_REQUEST_POLL_INTERVAL_MINUTES,
  });

  private octokit(token: string) {
    return new Octokit({ auth: token, userAgent: GITHUB_USER_AGENT });
  }

  public async checkAccess(
    token: string,
    { owner, name }: RepositoryRef,
  ): Promise<RepositoryAccess> {
    try {
      const { data } = await this.octokit(token).rest.repos.get({
        owner,
        repo: name,
      });

      const repository = {
        id: data.id,
        fullName: data.full_name,
        defaultBranch: data.default_branch,
      };

      return data.permissions?.push
        ? { status: "granted", repository }
        : { status: "readOnly", repository };
    } catch (error) {
      if (isInaccessible(error)) {
        return { status: "hidden" };
      }

      throw error;
    }
  }

  /**
   * Explains how the requester's human can let the GitHub App reach a repository it can't see,
   * linking to the existing installation's settings when the app is already installed on the
   * repository's owner, or to a new installation on that owner otherwise.
   *
   * @param token The requester's GitHub App user access token.
   * @param repository The repository the app couldn't reach.
   * @return The message to send to the requester.
   * @throws If no GitHub account exists with the repository owner's name.
   */
  public async describeAccessRequest(
    token: string,
    repository: RepositoryRef,
  ): Promise<string> {
    const octokit = this.octokit(token);
    const fullName = formatRepository(repository);

    const installations = await octokit.paginate(
      octokit.rest.apps.listInstallationsForAuthenticatedUser,
      { per_page: 100 },
    );

    const installation = installations.find(
      ({ account }) =>
        account &&
        "login" in account &&
        account.login.toLowerCase() === repository.owner.toLowerCase(),
    );

    if (installation) {
      return `The ${GITHUB_APP_NAME} GitHub App is installed on ${repository.owner} but can't access ${fullName}. Add ${repository.name} under "Repository access" at ${installation.html_url}, save, then reply here.`;
    }

    try {
      const { data: owner } = await octokit.rest.users.getByUsername({
        username: repository.owner,
      });

      const installUrl = `https://github.com/apps/${GITHUB_APP_SLUG}/installations/new?target_id=${owner.id}`;
      const request = `To work on ${fullName}, install the ${GITHUB_APP_NAME} GitHub App on ${owner.login} and give it access to ${repository.name}: ${installUrl}. Reply here once it's installed.`;

      return owner.type === "Organization"
        ? `${request} If you aren't an owner of ${owner.login}, GitHub sends them an approval request, so reply once they approve it.`
        : request;
    } catch (error) {
      if (isInaccessible(error)) {
        throw new Error(`No GitHub account named ${repository.owner} exists.`, {
          cause: error,
        });
      }

      throw error;
    }
  }

  /**
   * Checks that the GitHub App can reach a repository on the requester's behalf with the permission
   * a skill needs, asking their human to grant access mid-task and rechecking after each reply.
   *
   * Postcondition: the requester has been asked for access at most `MAX_ACCESS_REQUESTS` times.
   *
   * @param task The task that needs the repository.
   * @param token The requester's GitHub App user access token.
   * @param repository The repository to check.
   * @param permission Whether the task only reads the repository or also pushes to it.
   * @return The repository, once the app can reach it with `permission`.
   * @throws If the task pushes and the requester can only read the repository, they never reply,
   * or they still haven't granted access after the last request.
   */
  public async waitForAccess(
    task: IncomingTask,
    token: string,
    repository: RepositoryRef,
    permission: RepositoryPermission,
  ): Promise<AccessibleRepository> {
    const fullName = formatRepository(repository);

    for (let requests = 0; ; requests++) {
      const access = await this.checkAccess(token, repository);

      if (
        access.status === "granted" ||
        (access.status === "readOnly" && permission === "read")
      ) {
        return access.repository;
      }

      if (access.status === "readOnly") {
        throw new Error(
          `Your GitHub account can read ${fullName} but can't push to it, so no pull request can be opened there.`,
        );
      }

      const request = await this.describeAccessRequest(token, repository);

      if (requests === MAX_ACCESS_REQUESTS) {
        throw new Error(`Still can't access ${fullName}. ${request}`);
      }

      await task.step(
        `Waiting for access to ${fullName}`,
        async () => {
          try {
            await task.send(request, {
              timeoutMs: ACCESS_REPLY_TIMEOUT_MS,
              signal: task.signal,
            });
          } catch (error) {
            if (error instanceof TimeoutError) {
              throw new Error(`No reply arrived in time. ${request}`, {
                cause: error,
              });
            }

            if (error instanceof MessagesNotAcceptedError) {
              throw new Error(
                `Couldn't wait for access, since ${error.agent} takes no messages. ${request}`,
                { cause: error },
              );
            }

            if (error instanceof AgentNotFoundError) {
              throw new Error(
                `Couldn't wait for access, since ${error.agent} is no longer connected. ${request}`,
                { cause: error },
              );
            }

            if (error instanceof MessageFailedError) {
              throw new Error(
                `Couldn't wait for access, since ${error.agent} failed to answer (${error.message}). ${request}`,
                { cause: error },
              );
            }

            throw error;
          }
        },
        { done: `Heard back about access to ${fullName}` },
      );
    }
  }

  public signInUrl(redirectUri: string, state: string) {
    const url = new URL(GITHUB_AUTHORIZE_URL);

    url.search = new URLSearchParams({
      client_id: process.env.GITHUB_APP_CLIENT_ID ?? "",
      redirect_uri: redirectUri,
      state,
      allow_signup: "false",
    }).toString();

    return url.href;
  }

  public async exchangeCode(code: string, redirectUri: string) {
    const response = await fetch(GITHUB_ACCESS_TOKEN_URL, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": GITHUB_USER_AGENT,
      },
      body: JSON.stringify({
        client_id: process.env.GITHUB_APP_CLIENT_ID,
        client_secret: process.env.GITHUB_APP_CLIENT_SECRET,
        code,
        redirect_uri: redirectUri,
      }),
    });

    const { access_token, error, error_description } =
      (await response.json()) as GitHubAccessTokenResponse;

    if (!access_token) {
      throw new Error(
        `GitHub refused the sign-in: ${error_description ?? error ?? response.status}`,
      );
    }

    // WARNING: the token only proves who signed in, so the caller revokes it once it's read the user.
    return access_token;
  }

  public async revokeToken(token: string) {
    const clientId = process.env.GITHUB_APP_CLIENT_ID ?? "";

    const credentials = Buffer.from(
      `${clientId}:${process.env.GITHUB_APP_CLIENT_SECRET ?? ""}`,
    ).toString("base64");

    await fetch(`https://api.github.com/applications/${clientId}/token`, {
      method: "DELETE",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Basic ${credentials}`,
        "user-agent": GITHUB_USER_AGENT,
      },
      body: JSON.stringify({ access_token: token }),
    });
  }

  public async getUser(token: string): Promise<GitHubUser> {
    const { data } = await this.octokit(token).rest.users.getAuthenticated();

    return { id: data.id, login: data.login, name: data.name ?? data.login };
  }

  /**
   * Polls the GitHub Actions runs for a commit until they all finish, giving workflows a grace
   * period to start after the push, and reports their progress on each poll while some still run.
   *
   * @param token The requester's GitHub App user access token, which needs Actions read access.
   * @param repository The repository the commit was pushed to.
   * @param sha The commit whose runs to wait for.
   * @param watch The signal that stops the wait, how long to wait, and where progress goes.
   * @return Whether the runs passed or failed, with every failed job and its whole log, or that
   * no runs started or they didn't finish within the watch's timeout.
   */
  public async waitForCi(
    token: string,
    { owner, name }: RepositoryRef,
    sha: string,
    { signal, timeoutMs, onProgress }: CiWatch,
  ): Promise<CiOutcome> {
    const octokit = this.octokit(token);
    const startedAtMs = Date.now();

    for (;;) {
      const { data } = await octokit.rest.actions.listWorkflowRunsForRepo({
        owner,
        repo: name,
        head_sha: sha,
        per_page: 100,
      });

      const runs = data.workflow_runs;
      const elapsedMs = Date.now() - startedAtMs;
      const graceOver = elapsedMs >= CI_START_GRACE_MS;

      if (runs.length === 0 && graceOver) {
        return { status: "noRuns" };
      }

      const finishedRuns = runs.filter(({ status }) => status === "completed");
      const failedRuns = this.failedRuns(finishedRuns);

      if (runs.length > 0 && graceOver && finishedRuns.length === runs.length) {
        return failedRuns.length === 0
          ? { status: "passed" }
          : {
              status: "failed",
              failures: await this.describeFailures(
                octokit,
                { owner, name },
                failedRuns,
              ),
            };
      }

      if (elapsedMs >= timeoutMs) {
        return { status: "timedOut" };
      }

      if (finishedRuns.length < runs.length) {
        await onProgress({
          finished: finishedRuns.length,
          total: runs.length,
          failedWorkflows: failedRuns.map((run) => run.name ?? "Workflow"),
        });
      }

      await sleep(CI_POLL_INTERVAL_MS, undefined, { signal });
    }
  }

  public async readCiStatus(
    token: string,
    repository: RepositoryRef,
    sha: string,
    branch: string,
  ): Promise<CiStatus> {
    // WARNING: only the branch's runs count, which leaves out a pull request's runs on the same commit.
    const runs = await this.listRuns(
      this.octokit(token),
      repository,
      sha,
      branch,
    );

    if (runs.length === 0) {
      return "noRuns";
    }

    if (runs.some(({ status }) => status !== "completed")) {
      return "running";
    }

    return this.failedRuns(runs).length > 0 ? "failed" : "passed";
  }

  public async readCiFailures(
    token: string,
    repository: RepositoryRef,
    sha: string,
    branch: string,
  ): Promise<CiFailure[]> {
    const octokit = this.octokit(token);
    const runs = await this.listRuns(octokit, repository, sha, branch);

    return runs.every(({ status }) => status === "completed")
      ? this.describeFailures(octokit, repository, this.failedRuns(runs))
      : [];
  }

  public async getBranchHead(
    token: string,
    { owner, name }: RepositoryRef,
    branch: string,
  ) {
    const { data } = await this.octokit(token).rest.repos.getBranch({
      owner,
      repo: name,
      branch,
    });

    return data.commit.sha;
  }

  /**
   * Reads an issue as it stands now, whose title and body are whatever its author wrote.
   *
   * @param token The requester's GitHub App user access token.
   * @param repository The repository the issue belongs to.
   * @param number The issue's number.
   * @return The issue, or undefined when the number names a pull request or nothing the account
   * can see.
   */
  public async getIssue(
    token: string,
    { owner, name }: RepositoryRef,
    number: number,
  ): Promise<Issue | undefined> {
    try {
      const { data } = await this.octokit(token).rest.issues.get({
        owner,
        repo: name,
        issue_number: number,
      });

      return data.pull_request === undefined
        ? {
            number: data.number,
            title: data.title,
            body: data.body ?? "",
            url: data.html_url,
            open: data.state === "open",
            labels: data.labels.flatMap((label) =>
              typeof label === "string"
                ? [label]
                : label.name
                  ? [label.name]
                  : [],
            ),
          }
        : undefined;
    } catch (error) {
      if (isInaccessible(error)) {
        return undefined;
      }

      throw error;
    }
  }

  public async canPush(
    token: string,
    { owner, name }: RepositoryRef,
    login: string,
  ) {
    try {
      const { data } = await this.octokit(
        token,
      ).rest.repos.getCollaboratorPermissionLevel({
        owner,
        repo: name,
        username: login,
      });

      return PUSHING_PERMISSIONS.has(data.permission);
    } catch (error) {
      // INVARIANT: an account GitHub doesn't know on the repository, or whose permission can't be
      // read, can't push.
      if (isInaccessible(error)) {
        return false;
      }

      throw error;
    }
  }

  /**
   * Looks up an open pull request whose branch lives in the repository itself, so the agent can
   * push to it or stack on it.
   *
   * @param token The requester's GitHub App user access token.
   * @param repository The repository the pull request belongs to.
   * @param number The pull request's number.
   * @return The pull request's link and branches.
   * @throws If the pull request doesn't exist, is closed, or comes from a fork.
   */
  public async getPullRequest(
    token: string,
    repository: RepositoryRef,
    number: number,
  ): Promise<PullRequestInfo> {
    const fullName = formatRepository(repository);

    const { data } = await this.octokit(token)
      .rest.pulls.get({
        owner: repository.owner,
        repo: repository.name,
        pull_number: number,
      })
      .catch((error: unknown) => {
        throw isInaccessible(error)
          ? new Error(`Pull request #${number} doesn't exist in ${fullName}.`)
          : error;
      });

    if (data.state !== "open") {
      throw new Error(`Pull request #${number} in ${fullName} isn't open.`);
    }

    if (data.head.repo?.full_name.toLowerCase() !== fullName.toLowerCase()) {
      throw new Error(
        `Pull request #${number} comes from a fork, and the agent can only work on branches in ${fullName}.`,
      );
    }

    return {
      number,
      url: data.html_url,
      headBranch: data.head.ref,
      baseBranch: data.base.ref,
    };
  }

  public async createPullRequest(
    token: string,
    { owner, name }: RepositoryRef,
    pullRequest: NewPullRequest,
  ): Promise<OpenedPullRequest> {
    const { data } = await this.octokit(token).rest.pulls.create({
      owner,
      repo: name,
      ...pullRequest,
    });

    return { number: data.number, url: data.html_url };
  }

  public async findOpenPullRequest(
    token: string,
    { owner, name }: RepositoryRef,
    head: string,
  ): Promise<OpenedPullRequest | undefined> {
    const { data } = await this.octokit(token).rest.pulls.list({
      owner,
      repo: name,
      state: "open",
      head: `${owner}:${head}`,
    });

    return data.map(({ number, html_url }) => ({ number, url: html_url }))[0];
  }

  public async addLabels(
    token: string,
    { owner, name }: RepositoryRef,
    number: number,
    labels: string[],
  ) {
    await this.octokit(token).rest.issues.addLabels({
      owner,
      repo: name,
      issue_number: number,
      labels,
    });
  }

  public pullRequestOpenedTrigger(): JsonTrigger<
    JsonObject,
    GitHubPullRequestData
  > {
    const trigger = this.triggers.pull_request_opened;

    // WARNING: the agent can't check out a fork, so the trigger leaves out the SDK's option to review forks.
    const { includeForks, ...properties } = trigger.config.properties;

    return { ...trigger, config: { ...trigger.config, properties } };
  }

  public async listChangedLines(
    token: string,
    { owner, name }: RepositoryRef,
    number: number,
  ): Promise<ChangedLines> {
    const octokit = this.octokit(token);

    const files = await octokit.paginate(octokit.rest.pulls.listFiles, {
      owner,
      repo: name,
      pull_number: number,
      per_page: 100,
    });

    return new Map(
      files.map(({ filename, patch }) => [
        filename,
        commentableLines(patch ?? ""),
      ]),
    );
  }

  public async createReview(
    token: string,
    { owner, name }: RepositoryRef,
    number: number,
    { commitId, body, comments }: NewReview,
  ) {
    const { data } = await this.octokit(token).rest.pulls.createReview({
      owner,
      repo: name,
      pull_number: number,
      commit_id: commitId,
      body,
      event: "COMMENT",
      comments: comments.map((comment) => ({ ...comment, side: "RIGHT" })),
    });

    return data.html_url;
  }

  /**
   * Reads whether a pull request is still open, its review threads with their comments, and its
   * submitted reviews, leaving out comments of reviews that are still pending.
   *
   * @param token The requester's GitHub App user access token.
   * @param repository The pull request's repository.
   * @param number The pull request's number.
   * @return The pull request's state, its first 100 review threads, and its latest 50 reviews.
   * @throws If the pull request doesn't exist in the repository.
   */
  public async getReviewState(
    token: string,
    { owner, name }: RepositoryRef,
    number: number,
  ): Promise<ReviewState> {
    const data = await this.octokit(token).graphql<GraphQLReviewState>(
      REVIEW_STATE_QUERY,
      { owner, name, number },
    );

    const pullRequest = data.repository?.pullRequest;

    if (!pullRequest) {
      throw new Error(
        `Pull request #${number} doesn't exist in ${owner}/${name}.`,
      );
    }

    return {
      status: pullRequest.state,
      threads: pullRequest.reviewThreads.nodes.map((thread) => ({
        id: thread.id,
        path: thread.path,
        line: thread.line ?? undefined,
        isResolved: thread.isResolved,
        isOutdated: thread.isOutdated,
        comments: thread.comments.nodes
          .filter(({ state }) => state !== "PENDING")
          .map((comment) => feedbackComment(comment, comment.createdAt)),
      })),
      reviews: pullRequest.reviews.nodes.flatMap((review) =>
        review.submittedAt
          ? [
              {
                ...feedbackComment(review, review.submittedAt),
                state: review.state,
              },
            ]
          : [],
      ),
    };
  }

  public async replyToThread(token: string, threadId: string, body: string) {
    await this.octokit(token).graphql(REPLY_TO_THREAD_MUTATION, {
      threadId,
      body,
    });
  }

  public async resolveThread(token: string, threadId: string) {
    await this.octokit(token).graphql(RESOLVE_THREAD_MUTATION, { threadId });
  }

  public async commentOnPullRequest(
    token: string,
    { owner, name }: RepositoryRef,
    number: number,
    body: string,
  ) {
    await this.octokit(token).rest.issues.createComment({
      owner,
      repo: name,
      issue_number: number,
      body,
    });
  }

  private async listRuns(
    octokit: Octokit,
    { owner, name }: RepositoryRef,
    sha: string,
    branch: string,
  ) {
    const { data } = await octokit.rest.actions.listWorkflowRunsForRepo({
      owner,
      repo: name,
      head_sha: sha,
      branch,
      per_page: 100,
    });

    return data.workflow_runs;
  }

  private failedRuns(runs: WorkflowRun[]) {
    return runs.filter(
      ({ conclusion }) => !PASSING_CONCLUSIONS.has(conclusion ?? ""),
    );
  }

  private async describeFailures(
    octokit: Octokit,
    repository: RepositoryRef,
    failedRuns: WorkflowRun[],
  ): Promise<CiFailure[]> {
    const failedJobs = await Promise.all(
      failedRuns.map((run) => this.listFailedJobs(octokit, repository, run)),
    );

    return Promise.all(
      failedJobs
        .flat()
        .map((failedJob) =>
          this.describeFailure(octokit, repository, failedJob),
        ),
    );
  }

  private async listFailedJobs(
    octokit: Octokit,
    { owner, name }: RepositoryRef,
    run: WorkflowRun,
  ): Promise<FailedJob[]> {
    const { data } = await octokit.rest.actions.listJobsForWorkflowRun({
      owner,
      repo: name,
      run_id: run.id,
      filter: "latest",
    });

    const jobs = data.jobs.filter(
      ({ conclusion }) => !PASSING_CONCLUSIONS.has(conclusion ?? ""),
    );

    return jobs.length > 0
      ? jobs.map((job) => ({ run, job }))
      : [{ run, job: undefined }];
  }

  private async describeFailure(
    octokit: Octokit,
    { owner, name }: RepositoryRef,
    { run, job }: FailedJob,
  ): Promise<CiFailure> {
    const workflow = run.name ?? "Workflow";

    if (job === undefined) {
      return {
        workflow,
        job: workflow,
        steps: [],
        url: run.html_url,
        log: `The run concluded with ${run.conclusion} before any job ran.`,
      };
    }

    const log = await octokit.rest.actions
      .downloadJobLogsForWorkflowRun({ owner, repo: name, job_id: job.id })
      .then(({ data }) => String(data))
      .catch(() => "The job's logs are unavailable.");

    return {
      workflow,
      job: job.name,
      steps: (job.steps ?? [])
        .filter(({ conclusion }) => conclusion === "failure")
        .map((step) => step.name),
      url: job.html_url ?? run.html_url,
      log,
    };
  }
}

export const GitHubServices = new Services();
