import {
  defineTrigger,
  type IncomingTask,
  type SkillSubscription,
  type TriggerActivation,
  type TriggerContext,
  type TriggerSchedule,
} from "@agentjam/sdk";
import { githubOAuth } from "../connections/constants.js";
import { logPollFailure } from "../connections/utils.js";
import { GitHubServices } from "../github/services.js";
import type { RepositoryRef } from "../github/types.js";
import { parseRepository } from "../github/utils.js";
import { ReviewWatchCommands } from "./commands.js";
import {
  RECONCILE_INTERVAL_MS,
  REVIEW_FEEDBACK_TRIGGER_NAME,
  REVIEW_SUBSCRIPTION_DAYS,
  STALE_ROUND_MS,
  WATCH_TICK_MS,
} from "./constants.js";
import {
  reviewEventSchema,
  reviewFeedbackConfigSchema,
  type ReviewEvent,
  type ReviewFeedbackConfig,
  type ReviewSubscriptionChoice,
  type SubscribedPullRequest,
  type WatchKey,
} from "./types.js";
import { nextWatchStep, pendingFeedback } from "./utils.js";

class Services {
  public trigger() {
    return defineTrigger({
      description:
        "Fires when reviewers leave new feedback on one open pull request and then go quiet for a " +
        "couple of minutes, so comments posted one by one are addressed together, and once more " +
        "when the pull request is merged or closed, after which the schedule ends.",
      config: reviewFeedbackConfigSchema,
      event: reviewEventSchema,
      onScheduleActive: (schedule, context) => this.watch(schedule, context),
    });
  }

  public subscription(skill: string): SkillSubscription {
    return {
      skill,
      trigger: REVIEW_FEEDBACK_TRIGGER_NAME,
      expiresAfter: { count: REVIEW_SUBSCRIPTION_DAYS, unit: "day" },
      optional: true,
    };
  }

  public async subscribeRequester(
    task: IncomingTask,
    pullRequest: SubscribedPullRequest,
    { model, thinkingLevel, monitorCi }: ReviewSubscriptionChoice,
  ) {
    // WARNING: the SDK only lets a one-off task subscribe its requester, so a schedule's run starts no watch.
    if (task.scheduleId !== undefined) {
      return false;
    }

    // WARNING: a second live watch on the pull request would address each round twice.
    if (await ReviewWatchCommands.isWatching(task.from, pullRequest)) {
      return true;
    }

    const config: ReviewFeedbackConfig = {
      ...reviewFeedbackConfigSchema.parse({
        repository: pullRequest.repository,
        pullRequest: pullRequest.number,
      }),
      model,
      thinkingLevel,
      monitorCi,
    };

    task.subscribe(config);

    return true;
  }

  /**
   * Watches a schedule's pull request while this session holds the schedule: checks it whenever
   * the watch's next check falls due, which a review webhook brings forward, and fires a round
   * event once there's feedback to address, or an end event once the watch is over.
   *
   * Postcondition: the watch is recorded, and removed again once the schedule ended for good.
   *
   * @param schedule The Monitor Pull Request Reviews schedule, with its trigger config.
   * @param context Fires the schedule's events and reads its GitHub token.
   * @return How to stop watching.
   */
  public async watch(
    schedule: TriggerSchedule<ReviewFeedbackConfig>,
    context: TriggerContext<ReviewEvent>,
  ): Promise<TriggerActivation> {
    const { config } = schedule;
    const key = { requester: schedule.from, scheduleId: schedule.id };

    await ReviewWatchCommands.open(key, {
      principal: schedule.principal,
      repository: config.repository,
      pullRequest: config.pullRequest,
      expiresAt: schedule.expiresAt,
    });

    let checking: Promise<void> | undefined;

    const tick = () => {
      checking ??= this.check(key, config, context)
        .catch((error) => this.checkFailed(key, error))
        .finally(() => {
          checking = undefined;
        });
    };

    const timer = setInterval(tick, WATCH_TICK_MS);

    tick();

    return {
      stop: async ({ reason }) => {
        clearInterval(timer);
        await checking;

        if (reason === "ended") {
          await ReviewWatchCommands.remove(key);
        }
      },
    };
  }

  public async recordActivity(
    repositoryId: number,
    pullRequest: number,
    delayMs: number,
  ) {
    await ReviewWatchCommands.recordActivity(
      repositoryId,
      pullRequest,
      new Date(Date.now() + delayMs),
    );
  }

  private async check(
    key: WatchKey,
    config: ReviewFeedbackConfig,
    context: TriggerContext<ReviewEvent>,
  ) {
    const watch = await ReviewWatchCommands.find(key);
    const now = Date.now();

    const roundRunning =
      watch?.roundStartedAt !== undefined &&
      now - watch.roundStartedAt.getTime() < STALE_ROUND_MS;

    if (
      !watch ||
      watch.endedAt ||
      roundRunning ||
      watch.nextCheckAt.getTime() > now
    ) {
      return;
    }

    const token = await context.credentials(githubOAuth);
    const ref = parseRepository(config.repository);

    const repositoryId =
      watch.repositoryId ?? (await this.repositoryId(token, ref));

    const watched = {
      principal: watch.principal,
      repositoryId,
      pullRequest: config.pullRequest,
    };

    const state = await GitHubServices.getReviewState(
      token,
      ref,
      config.pullRequest,
    );

    const handled = await ReviewWatchCommands.handledCommentIds(watched);
    const feedback = pendingFeedback(state, handled, config.includeBots);
    const step = nextWatchStep(state, feedback, watch, config.maxRounds, now);
    const pullRequest = `${config.repository}#${config.pullRequest}`;

    switch (step.action) {
      case "round": {
        const round = watch.round + 1;

        // WARNING: the round is recorded as started before its event fires, because the run the
        // event starts can finish, and clear that record, before `fire` returns.
        await ReviewWatchCommands.startRound(key, round, repositoryId);

        try {
          await context.fire({
            id: `review:${key.scheduleId}:round-${round}`,
            summary: `New review feedback on ${pullRequest} is ready for round ${round}.`,
            data: { ...config, kind: "round", round },
          });
        } catch (error) {
          await ReviewWatchCommands.abandonRound(key, watch.round);

          throw error;
        }

        return;
      }

      case "end":
        await context.fire({
          id: `review:${key.scheduleId}:end`,
          summary: `Stopped watching ${pullRequest} for review feedback.`,
          data: {
            ...config,
            kind: "end",
            ending: step.ending,
          },
        });

        await ReviewWatchCommands.end(key, repositoryId);

        return;

      case "wait":
        await ReviewWatchCommands.scheduleCheck(
          key,
          step.nextCheckAt,
          repositoryId,
        );

        return;

      default: {
        const unhandled: never = step;

        return unhandled;
      }
    }
  }

  private async checkFailed(key: WatchKey, error: unknown) {
    logPollFailure(error);

    await ReviewWatchCommands.scheduleCheck(
      key,
      new Date(Date.now() + RECONCILE_INTERVAL_MS),
    ).catch(console.error);
  }

  private async repositoryId(token: string, ref: RepositoryRef) {
    const access = await GitHubServices.checkAccess(token, ref);

    if (access.status === "hidden") {
      throw new Error(
        `The requester's GitHub account can't see ${ref.owner}/${ref.name}.`,
      );
    }

    return access.repository.id;
  }
}

export const ReviewWatchServices = new Services();
