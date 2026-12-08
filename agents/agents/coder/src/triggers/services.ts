import {
  defineTrigger,
  type IncomingTask,
  type TriggerActivation,
  type TriggerContext,
  type TriggerSchedule,
} from "@agentjam/sdk";
import { readGitHubEvent } from "@agentjam/sdk/github";
import { githubOAuth } from "../connections/constants.js";
import { logPollFailure } from "../connections/utils.js";
import { GitHubServices } from "../github/services.js";
import { parseRepository } from "../github/utils.js";
import { WatermarkCommands } from "../watermarks/commands.js";
import { TriggerFiringCommands } from "./commands.js";
import {
  CI_FAILED_TRIGGER_NAME,
  DAY_MS,
  HOUR_MS,
  ISSUE_LABELED_TRIGGER_NAME,
  TRIGGER_LIMITS,
} from "./constants.js";
import {
  ciFailedConfigSchema,
  ciFailedEventSchema,
  issueLabeledConfigSchema,
  issueLabeledDeliverySchema,
  issueLabeledEventSchema,
  type CiFailedConfig,
  type CiFailedEvent,
  type Firing,
  type IssueLabeledConfig,
  type IssueLabeledDelivery,
  type LabeledIssue,
  type WatchedBranch,
} from "./types.js";
import { labeledIssueEventKey, limitReached, shortSha } from "./utils.js";

/**
 * The triggers that start Implement Change runs from a repository's own activity: an issue a
 * maintainer labeled, and CI failing on the default branch. Each holds its runs to a limit per
 * principal and repository.
 */
class Services {
  public issueLabeledTrigger() {
    return defineTrigger({
      description:
        "Fires when one label is added to an issue of a GitHub repository, as the agent's GitHub " +
        "App reports it. A run works on the issue only when the account that added the label can " +
        "push to the repository, at most 5 times an hour and 20 times a day for a repository, and " +
        "once an hour for one issue, and every other run ends at no cost.",
      config: issueLabeledConfigSchema,
      event: issueLabeledDeliverySchema,
      onScheduleActive: (schedule, context) =>
        this.watchIssues(schedule, context),
    });
  }

  public ciFailedTrigger() {
    return defineTrigger({
      description:
        "Fires when every GitHub Actions run for the newest commit on a GitHub repository's " +
        "default branch has finished and one failed, once per commit, and at most once an hour " +
        "and 4 times a day for a repository.",
      config: ciFailedConfigSchema,
      event: ciFailedEventSchema,
      onScheduleActive: (schedule, context) => this.watchCi(schedule, context),
    });
  }

  public async watchIssues(
    { config: { repository, label } }: TriggerSchedule<IssueLabeledConfig>,
    context: TriggerContext<IssueLabeledDelivery>,
  ): Promise<TriggerActivation> {
    const { id } = await this.requirePushAccess(repository, context);

    return { eventKeys: [labeledIssueEventKey(id, label)] };
  }

  public async readLabeledIssue(
    task: Pick<IncomingTask, "event" | "credentials">,
  ): Promise<LabeledIssue> {
    const { repository, repositoryId, sender, payload } =
      issueLabeledEventSchema.parse(await readGitHubEvent(task, githubOAuth));

    return {
      repository,
      repositoryId,
      number: payload.issue.number,
      label: payload.label.name,
      labeler: sender,
    };
  }

  public async admitLabeled(
    token: string,
    principal: string,
    { repository, repositoryId, number, label, labeler }: LabeledIssue,
  ) {
    // WARNING: an issue template can add a label to an issue anyone opens, and so can a workflow,
    // so the label alone doesn't show a maintainer asked for the work.
    if (
      !(await GitHubServices.canPush(
        token,
        parseRepository(repository),
        labeler,
      ))
    ) {
      return `${labeler} added "${label}" to ${repository}#${number} and can't push to the repository.`;
    }

    const firing: Firing = {
      trigger: ISSUE_LABELED_TRIGGER_NAME,
      principal,
      repositoryId,
      subject: `#${number}`,
    };

    const reached = await this.heldBack(firing);

    if (reached !== undefined) {
      return `${ISSUE_LABELED_TRIGGER_NAME} is held back for ${repository}#${number}: ${reached}.`;
    }

    await TriggerFiringCommands.record(firing);

    return undefined;
  }

  public async watchCi(
    schedule: TriggerSchedule<CiFailedConfig>,
    context: TriggerContext<CiFailedEvent>,
  ): Promise<TriggerActivation> {
    const { config } = schedule;

    const watched: WatchedBranch = {
      watermarkKey: `${schedule.from}/${schedule.id}`,
      principal: schedule.principal,
      repository: await this.requirePushAccess(config.repository, context),
      ref: parseRepository(config.repository),
    };

    let polling: Promise<void> | undefined;

    const poll = () => {
      polling ??= this.pollCi(watched, context)
        .catch(logPollFailure)
        .finally(() => {
          polling = undefined;
        });
    };

    const timer = setInterval(poll, config.pollIntervalMinutes * 60_000);

    poll();

    return {
      stop: async () => {
        clearInterval(timer);
        await polling;
      },
    };
  }

  /**
   * Checks the default branch's newest commit, and fires once for a commit whose runs all
   * finished with a failure, when the repository is within its limit.
   *
   * Postcondition: the watermark names the commit a run was last started for. A failing commit
   * held back by the limit is left for a later poll, which fires for whatever commit is newest
   * and failing by then.
   *
   * @param branch The watched default branch, with the schedule's watermark key and principal.
   * @param context Fires the schedule's events and reads its GitHub token.
   */
  private async pollCi(
    { watermarkKey, principal, repository, ref }: WatchedBranch,
    context: TriggerContext<CiFailedEvent>,
  ) {
    const token = await context.credentials(githubOAuth);
    const branch = repository.defaultBranch;
    const sha = await GitHubServices.getBranchHead(token, ref, branch);
    const watermark = await WatermarkCommands.get(watermarkKey);

    if (
      watermark?.sha === sha ||
      (await GitHubServices.readCiStatus(token, ref, sha, branch)) !== "failed"
    ) {
      return;
    }

    const firing: Firing = {
      trigger: CI_FAILED_TRIGGER_NAME,
      principal,
      repositoryId: repository.id,
      subject: sha,
    };

    const reached = await this.heldBack(firing);

    if (reached !== undefined) {
      console.warn(
        `Held back ${firing.trigger} for ${repository.fullName}@${shortSha(sha)}: ${reached}.`,
      );

      return;
    }

    await context.fire({
      id: `github:${repository.id}:${CI_FAILED_TRIGGER_NAME}:${sha}`,
      summary: `CI failed on ${branch} of ${repository.fullName} at ${shortSha(sha)}.`,
      data: {
        repository: repository.fullName,
        repositoryId: repository.id,
        branch,
        sha,
      },
    });

    await TriggerFiringCommands.record(firing);
    await WatermarkCommands.set(watermarkKey, { sha });
  }

  private async requirePushAccess(repository: string, context: TriggerContext) {
    const access = await GitHubServices.checkAccess(
      await context.credentials(githubOAuth),
      parseRepository(repository),
    );

    // INVARIANT: a schedule only activates while its account can push to the repository, as every
    // run it starts needs to.
    if (access.status !== "granted") {
      throw new Error(
        `The schedule's GitHub account can't push to ${repository}, so the repository isn't watched for work.`,
      );
    }

    return access.repository;
  }

  private async heldBack(firing: Firing) {
    const now = Date.now();
    const latest = await TriggerFiringCommands.findLatest(firing);

    return limitReached(
      TRIGGER_LIMITS[firing.trigger],
      {
        lastHour: await TriggerFiringCommands.countSince(
          firing,
          new Date(now - HOUR_MS),
        ),
        lastDay: await TriggerFiringCommands.countSince(
          firing,
          new Date(now - DAY_MS),
        ),
        subjectFiredAt: latest?.firedAt,
      },
      now,
    );
  }
}

export const TriggerServices = new Services();
