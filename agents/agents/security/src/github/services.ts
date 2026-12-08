import { errorMessage } from "@agentjam/lib-errors";
import {
  AgentDeclinedError,
  defineTrigger,
  type TriggerActivation,
  type TriggerContext,
  type TriggerSchedule,
} from "@agentjam/sdk";
import {
  githubTriggers,
  type GitHubMergedPullRequestData,
} from "@agentjam/sdk/github";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { githubOAuth } from "../connections/constants.js";
import { WatermarkCommands } from "../watermarks/commands.js";
import { GitHubCommands, MergeScheduleCommands } from "./commands.js";
import {
  DEPLOYMENT_POLL_INTERVAL_MS,
  DEPLOYMENT_TIMEOUT_MS,
  MAX_CHANGED_FILES,
} from "./constants.js";
import {
  mergeTriggerConfigSchema,
  type DeploymentOutcome,
  type GitHubDeploymentState,
  type MergedChanges,
  type OwnedRepository,
} from "./types.js";
import { toChangedFile } from "./utils.js";

class Services {
  private readonly triggers = githubTriggers(githubOAuth, {
    watermarks: WatermarkCommands,
  });

  public mergedPullRequestTrigger() {
    const trigger = this.triggers.pull_request_merged;
    const { properties } = z.toJSONSchema(mergeTriggerConfigSchema);

    return defineTrigger({
      ...trigger,
      config: {
        ...trigger.config,
        properties: { ...trigger.config.properties, ...properties },
      },
      onScheduleActive: (schedule, context) =>
        this.watchMergedPullRequests(schedule, context),
    });
  }

  public async loadMergedChanges(
    token: string,
    { repository, number }: GitHubMergedPullRequestData,
  ): Promise<MergedChanges> {
    const [pullRequest, files] = await Promise.all([
      GitHubCommands.getPullRequest(token, repository, number),
      GitHubCommands.listPullRequestFiles(token, repository, number),
    ]);

    const shownFiles = files.slice(0, MAX_CHANGED_FILES);

    return {
      repository,
      number,
      title: pullRequest.title,
      description: pullRequest.body ?? "",
      url: pullRequest.html_url,
      author: pullRequest.user?.login ?? "unknown",
      baseBranch: pullRequest.base.ref,
      mergeCommitSha: pullRequest.merge_commit_sha,
      files: shownFiles.map(toChangedFile),
      omittedFileCount:
        (pullRequest.changed_files ?? files.length) - shownFiles.length,
    };
  }

  public async ownedRepository(
    token: string,
    repository: string,
    branch: string | undefined,
  ): Promise<OwnedRepository> {
    const found = await GitHubCommands.getRepository(token, repository).catch(
      (error: unknown) => {
        throw new AgentDeclinedError(
          `${repository} can't be read with the GitHub account you connected: ${errorMessage(error)}`,
        );
      },
    );

    // INVARIANT: being able to read a repository isn't enough to have it reviewed, since a review
    // reads all of its code and may have a pull request opened against it.
    if (found.permissions?.admin !== true) {
      throw new AgentDeclinedError(
        `Only a repository you own or administer can be reviewed, and the GitHub account you connected ` +
          `doesn't administer ${repository}.`,
      );
    }

    return { repository, branch: branch ?? found.default_branch };
  }

  /**
   * Waits until a commit is deployed to a GitHub deployment environment, or `DEPLOYMENT_TIMEOUT_MS` passes.
   *
   * @param token An access token that can read the repository's deployments.
   * @param repository The repository, as owner/name.
   * @param sha The commit to wait for.
   * @param environment The deployment environment that serves the website.
   * @param signal Aborts the wait when it fires.
   * @return Whether the commit's latest deployment succeeded, failed, or didn't finish in time.
   */
  public async awaitDeployment(
    token: string,
    repository: string,
    sha: string,
    environment: string,
    signal: AbortSignal,
  ): Promise<DeploymentOutcome> {
    const deadline = Date.now() + DEPLOYMENT_TIMEOUT_MS;

    while (Date.now() < deadline) {
      const state = await this.latestDeploymentState(
        token,
        repository,
        sha,
        environment,
      );

      switch (state) {
        case "success":
        case "inactive":
          return "succeeded";

        case "failure":
        case "error":
          return "failed";

        case "in_progress":
        case "queued":
        case "pending":
        case undefined:
          break;

        default: {
          const unknown: never = state;
          throw new Error(`Unknown deployment state: ${String(unknown)}`);
        }
      }

      await sleep(DEPLOYMENT_POLL_INTERVAL_MS, undefined, { signal });
    }

    return "timed_out";
  }

  public async deploymentEnvironmentOf(scheduleId: string | undefined) {
    if (scheduleId === undefined) {
      return undefined;
    }

    const mergeSchedule =
      await MergeScheduleCommands.findBySchedule(scheduleId);

    return mergeSchedule?.deploymentEnvironment;
  }

  private async watchMergedPullRequests(
    schedule: TriggerSchedule,
    context: TriggerContext,
  ): Promise<TriggerActivation> {
    const { deploymentEnvironment } = mergeTriggerConfigSchema.parse(
      schedule.config,
    );

    if (deploymentEnvironment !== undefined) {
      await MergeScheduleCommands.save(schedule.id, deploymentEnvironment);
    }

    const activation = await this.triggers.pull_request_merged.onScheduleActive(
      schedule,
      context,
    );

    return {
      ...activation,
      stop: async ({ reason }) => {
        await activation?.stop?.({ reason });

        if (reason === "ended") {
          await MergeScheduleCommands.remove(schedule.id);
        }
      },
    };
  }

  private async latestDeploymentState(
    token: string,
    repository: string,
    sha: string,
    environment: string,
  ): Promise<GitHubDeploymentState | undefined> {
    const [deployment] = await GitHubCommands.listDeployments(
      token,
      repository,
      sha,
      environment,
    );

    if (deployment === undefined) {
      return undefined;
    }

    const [status] = await GitHubCommands.listDeploymentStatuses(
      token,
      repository,
      deployment.id,
    );

    return status?.state;
  }
}

export const GitHubServices = new Services();
