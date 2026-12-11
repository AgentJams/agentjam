import { MarkdownPromptRenderer } from "@4arch/strompt";
import { errorMessage } from "@agentjam/lib-errors";
import { defineSkill, type Agent, type IncomingTask } from "@agentjam/sdk";
import { z } from "zod";
import { TaskCheckpointCommands } from "../../checkpoints/commands.js";
import { githubOAuth } from "../../connections/constants.js";
import { ConversationCommands } from "../../conversations/commands.js";
import { GitHubServices } from "../../github/services.js";
import type {
  AccessibleRepository,
  RepositoryRef,
} from "../../github/types.js";
import { parseRepository } from "../../github/utils.js";
import {
  DEFAULT_MODEL,
  REVIEW_REPLIES_FILE_PATH,
  SUPPORTED_MODELS,
} from "../../pi/constants.js";
import { PiServices } from "../../pi/services.js";
import {
  reviewRepliesFileSchema,
  type ReviewRepliesFile,
} from "../../pi/types.js";
import { sessionId } from "../../pi/utils.js";
import { ReviewWatchCommands } from "../../reviews/commands.js";
import {
  DEFAULT_REVIEW_ROUNDS,
  MAX_REVIEW_ROUNDS,
  RECONCILE_INTERVAL_MS,
  REVIEW_FEEDBACK_TRIGGER_NAME,
} from "../../reviews/constants.js";
import { ReviewWatchServices } from "../../reviews/services.js";
import type {
  ReviewFeedback,
  ReviewFeedbackConfig,
  ReviewRoundEvent,
  WatchedPullRequest,
  WatchEnding,
  WatchKey,
} from "../../reviews/types.js";
import {
  feedbackCommentIds,
  hasFeedback,
  pendingFeedback,
  pullRequestUrl,
  watchEndingText,
  withMarker,
} from "../../reviews/utils.js";
import { RunServices } from "../../runs/services.js";
import type { SandboxSession } from "../../runs/types.js";
import { TaskServices } from "../../task/services.js";
import {
  IMPLEMENT_CHANGE_SKILL_NAME,
  MAINTAIN_REPOSITORY_SKILL_NAME,
  MONITOR_REVIEWS_PRICE,
  MONITOR_REVIEWS_SKILL_NAME,
  PULL_REQUEST_INFO_ARTIFACT_KEY,
  REVIEW_ROUNDS_ARTIFACT_KEY,
} from "../constants.js";
import {
  thinkingLevelField,
  type MonitorReviewsInput,
  type ReplyTally,
} from "../types.js";
import {
  midTaskMessages,
  modelDescription,
  pullRequestInfoArtifact,
  refineThinkingLevel,
  reviewRoundReport,
  reviewRoundsReport,
  taskKey,
} from "../utils.js";

// WARNING: the runs of a subscription carry no input, so the schema fills in its defaults instead of
// refusing them, and the config the subscription was started with sets the model and CI monitoring.
export const monitorReviewsInputSchema = z
  .object({
    model: z
      .enum(SUPPORTED_MODELS)
      .default(DEFAULT_MODEL)
      .describe(modelDescription("The model that addresses the feedback")),
    thinkingLevel: thinkingLevelField,
    monitorCi: z
      .boolean()
      .default(false)
      .describe(
        "Whether to wait for GitHub Actions after each round's push, pushing fixes when they fail",
      ),
  })
  .superRefine(refineThinkingLevel)
  .prefault({});

const description = () => {
  const skillRenderer = new MarkdownPromptRenderer();

  skillRenderer.section(MONITOR_REVIEWS_SKILL_NAME, (section) => {
    section
      .subsection("Description", (subsection) => {
        subsection.text(
          "Watches one open pull request for review comments and addresses each round of them " +
            "in a cloud sandbox: a coding agent makes the changes reviewers asked for and pushes " +
            "them, replies to each review thread, and resolves the threads it fully addressed, " +
            "explaining instead where it disagrees. Replies are posted as the requester's GitHub " +
            "account through the agent's GitHub App. It only runs on its trigger, one run per " +
            "round of feedback.",
        );
      })
      .subsection("Subscription", (subsection) => {
        subsection.text(
          `A one-off "${IMPLEMENT_CHANGE_SKILL_NAME}" or "${MAINTAIN_REPOSITORY_SKILL_NAME}" task ` +
            "subscribes its requester to this skill on the pull request it opens or pushes to, " +
            "with the task's model and monitorCi, so those pull requests need no schedule.",
        );
      })
      .subsection("Schedule", (subsection) => {
        subsection.unorderedList(
          "For any other pull request, such as one a scheduled run opened, call schedule_task " +
            `with trigger "${REVIEW_FEEDBACK_TRIGGER_NAME}" and config ` +
            '{"repository":"owner/name","pullRequest":2,"maxRounds":5,"includeBots":false}, where',
          (list) => {
            list
              .bullet(
                "pullRequest is an open pull request from the repository itself rather than a fork.",
              )
              .bullet(
                "A run starts once reviewers leave new feedback and then go quiet for a couple of minutes, so comments posted one by one are addressed together.",
              )
              .bullet(
                `maxRounds is how many rounds of feedback to address, up to ${MAX_REVIEW_ROUNDS}, and defaults to ${DEFAULT_REVIEW_ROUNDS}.`,
              )
              .bullet(
                "includeBots addresses comments from bot accounts too, which are skipped by default.",
              )
              .bullet(
                "The schedule's text may add notes for addressing the feedback.",
              )
              .bullet(
                "The schedule ends itself once the pull request is merged or closed, its rounds are used up, or a week goes by without feedback. end_schedule or expiresAt ends it sooner.",
              );
          },
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          `Each round's run delivers reviews.md, under the artifact key "${REVIEW_ROUNDS_ARTIFACT_KEY}", ` +
            "with what it pushed and replied, and pull-request.json, under " +
            `"${PULL_REQUEST_INFO_ARTIFACT_KEY}". A last run, once the watch is over, delivers ` +
            "reviews.md with every round and why the schedule ended. " +
            midTaskMessages(),
        );
      });
  });

  return skillRenderer.render();
};

export const monitorPullRequestReviews = defineSkill({
  name: MONITOR_REVIEWS_SKILL_NAME,
  description: description(),
  price: MONITOR_REVIEWS_PRICE,
  connections: [githubOAuth],
  input: monitorReviewsInputSchema,
  runsAs: ["trigger"],
  resumable: true,
  triggers: {
    [REVIEW_FEEDBACK_TRIGGER_NAME]: ReviewWatchServices.trigger(),
  },
  perform: async (task, { agent }) => {
    const {
      scheduleId,
      event: { data: event },
    } = task;

    if (scheduleId === undefined) {
      throw new Error(
        `"${MONITOR_REVIEWS_SKILL_NAME}" only runs as a schedule on its "${REVIEW_FEEDBACK_TRIGGER_NAME}" trigger.`,
      );
    }

    const input: MonitorReviewsInput = {
      model: event.model ?? task.input.model,
      thinkingLevel: event.thinkingLevel ?? task.input.thinkingLevel,
      monitorCi: event.monitorCi ?? task.input.monitorCi,
    };

    const key = { requester: task.from, scheduleId };

    try {
      if (event.kind === "end") {
        await endWatch(task, agent, key, event, event.ending);
      } else {
        await addressRound(task, key, event, input);

        if (event.round >= event.maxRounds) {
          await endWatch(task, agent, key, event, "rounds");
        }
      }
    } catch (error) {
      if (!task.handedOver) {
        await ReviewWatchCommands.finishRound(
          key,
          new Date(Date.now() + RECONCILE_INTERVAL_MS),
        );
      }

      throw error;
    }

    await ReviewWatchCommands.finishRound(key, new Date());
  },
});

const addressRound = async (
  task: IncomingTask,
  key: WatchKey,
  { repository: fullName, pullRequest, includeBots, round }: ReviewRoundEvent,
  input: MonitorReviewsInput,
) => {
  const { token, repository } = await RunServices.reachRepository(
    task,
    { repository: fullName, model: input.model },
    "push",
  );

  const repositoryRef = parseRepository(repository.fullName);

  const { url, headBranch } = await GitHubServices.getPullRequest(
    token,
    repositoryRef,
    pullRequest,
  );

  await task.deliver(
    pullRequestInfoArtifact({
      repository: repository.fullName,
      number: pullRequest,
      url,
      branch: headBranch,
    }),
  );

  const watched: WatchedPullRequest = {
    principal: task.principal,
    repositoryId: repository.id,
    pullRequest,
  };

  const state = await GitHubServices.getReviewState(
    token,
    repositoryRef,
    pullRequest,
  );

  const handled = await ReviewWatchCommands.handledCommentIds(watched);
  const feedback = pendingFeedback(state, handled, includeBots);

  const roundReport = hasFeedback(feedback)
    ? await addressFeedback(task, repository, watched, feedback, input, round)
    : `## Round ${round}\n\nAn earlier attempt already addressed this round's feedback.`;

  await ReviewWatchCommands.markHandled(watched, feedbackCommentIds(feedback));
  await ReviewWatchCommands.saveRound(key, roundReport);
  await task.deliver(reviewRoundsReport(url, [roundReport]));
};

const endWatch = async (
  task: IncomingTask,
  agent: Agent,
  key: WatchKey,
  { repository, pullRequest, maxRounds }: ReviewFeedbackConfig,
  ending: WatchEnding,
) => {
  const watch = await ReviewWatchCommands.find(key);
  const reason = watchEndingText(ending, maxRounds);

  await task.deliver(
    reviewRoundsReport(
      pullRequestUrl(repository, pullRequest),
      watch?.rounds ?? [],
      reason,
    ),
  );

  await agent.endSchedule(task.from, key.scheduleId, reason);
};

/**
 * Has pi address one round of review feedback in a sandboxed checkout of the pull request's
 * branch, then pushes its commits and posts its replies, resolving the threads it fully
 * addressed.
 *
 * Postcondition: the sandbox is closed and its cost and the model's cost are billed to the task.
 *
 * @param task The Monitor Pull Request Reviews task.
 * @param repository The pull request's repository.
 * @param watched The pull request.
 * @param feedback The round's unresolved threads and review summaries.
 * @param input The task's input, with the model and whether to monitor CI.
 * @param round The round's number, from 1.
 * @return The round's report, written for the requester.
 * @throws If the pull request isn't open or the run fails.
 */
const addressFeedback = async (
  task: IncomingTask,
  repository: AccessibleRepository,
  watched: WatchedPullRequest,
  feedback: ReviewFeedback,
  { model, thinkingLevel, monitorCi }: MonitorReviewsInput,
  round: number,
) => {
  const { pullRequest } = watched;
  const token = await task.credentials(githubOAuth);
  const repositoryRef = parseRepository(repository.fullName);

  const plan = await RunServices.planBranches(
    task,
    token,
    repositoryRef,
    repository.defaultBranch,
    { pullRequest },
  );

  const opened = await ConversationCommands.find(watched);

  const session: SandboxSession = {
    token,
    repository,
    plan,
    model,
    thinkingLevel,
    job: "pullRequest",
    session: {
      id: sessionId(`reviews-${task.scheduleId ?? task.id}`),
      forkFrom: opened?.sessionId,
    },
    continues: undefined,
    keepsLedger: false,
    maxPullRequests: 1,
    brief: await TaskServices.brief(task, { attachments: "none" }),
  };

  let roundReport = "";

  await RunServices.inSandbox(task, session, async (sandbox, resumption) => {
    await TaskServices.writeReviewFeedback(sandbox, feedback);

    const prompt = PiServices.openingPrompt(
      PiServices.reviewRoundPrompt(feedback),
      resumption,
      await sandbox.forksSession(),
      "opening",
    );

    const run = await task.step(
      `Addressing round ${round} of review feedback on #${pullRequest} with ${model}`,
      async () => {
        const addressed = await RunServices.code(task, sandbox, prompt);

        if (addressed.failure) {
          throw new Error(`Round ${round} failed: ${addressed.failure}`);
        }

        return addressed;
      },
      {
        done: `Addressed round ${round} of review feedback on #${pullRequest} with ${model}`,
      },
    );

    const replies = (await sandbox.readJsonFile(
      REVIEW_REPLIES_FILE_PATH,
      reviewRepliesFileSchema,
    )) ?? { threads: [], comment: undefined };

    const pushedSha =
      (await sandbox.commitCountSinceCheckout()) > 0
        ? await sandbox.push(await task.credentials(githubOAuth))
        : undefined;

    if (pushedSha !== undefined) {
      await TaskCheckpointCommands.savePushedSha(taskKey(task), pushedSha);
    }

    const tally = await postReplies(
      await task.credentials(githubOAuth),
      repositoryRef,
      pullRequest,
      feedback,
      replies,
    );

    const ciResult =
      monitorCi && pushedSha !== undefined
        ? await RunServices.monitorCi(
            task,
            sandbox,
            repositoryRef,
            pushedSha,
            prompt,
          )
        : undefined;

    await sandbox.deliverOutputs(task);

    roundReport = reviewRoundReport(
      round,
      pushedSha,
      tally,
      run.summary,
      ciResult,
    );
  });

  return roundReport;
};

/**
 * Posts pi's replies to the round's review threads, resolving those pi fully addressed, and its
 * answer to the review summaries as a comment, marking each so later rounds skip them.
 *
 * @param token The requester's GitHub App user access token.
 * @param repository The pull request's repository.
 * @param number The pull request's number.
 * @param feedback The round's threads and reviews, the only ones replied to.
 * @param replies pi's replies file.
 * @return How many replies were posted and threads resolved, and what GitHub refused.
 */
const postReplies = async (
  token: string,
  repository: RepositoryRef,
  number: number,
  { threads, reviews }: ReviewFeedback,
  replies: ReviewRepliesFile,
) => {
  const threadIds = new Set(threads.map(({ id }) => id));

  const tally: ReplyTally = {
    replied: 0,
    resolved: 0,
    commented: false,
    failures: [],
  };

  for (const { threadId, reply, resolved } of replies.threads) {
    if (!threadIds.has(threadId)) {
      continue;
    }

    try {
      await GitHubServices.replyToThread(token, threadId, withMarker(reply));
      tally.replied++;

      if (resolved) {
        await GitHubServices.resolveThread(token, threadId);
        tally.resolved++;
      }
    } catch (error) {
      // WARNING: the round's changes are already pushed, so a refused reply is reported rather than failing the task.
      tally.failures.push(errorMessage(error));
    }
  }

  if (replies.comment?.trim() && reviews.length > 0) {
    try {
      await GitHubServices.commentOnPullRequest(
        token,
        repository,
        number,
        withMarker(replies.comment),
      );

      tally.commented = true;
    } catch (error) {
      tally.failures.push(errorMessage(error));
    }
  }

  return tally;
};
