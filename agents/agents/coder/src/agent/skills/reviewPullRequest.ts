import { MarkdownPromptRenderer } from "@4arch/strompt";
import { acceptanceOf, acceptanceSchema } from "@agentjam/lib-harness";
import { accept, defineSkill, reject, type IncomingTask } from "@agentjam/sdk";
import type { GitHubPullRequestData } from "@agentjam/sdk/github";
import { z } from "zod";
import { TaskCheckpointCommands } from "../../checkpoints/commands.js";
import type { PostedReview } from "../../checkpoints/types.js";
import { githubOAuth } from "../../connections/constants.js";
import {
  PULL_REQUEST_OPENED_TRIGGER_NAME,
  REPOSITORY_PATTERN,
} from "../../github/constants.js";
import { GitHubServices } from "../../github/services.js";
import type { RepositoryRef } from "../../github/types.js";
import { isUnprocessable, parseRepository } from "../../github/utils.js";
import {
  DEFAULT_MODEL,
  MAX_REVIEW_COMMENTS,
  REVIEW_FILE_PATH,
  SUPPORTED_MODELS,
} from "../../pi/constants.js";
import { PiServices } from "../../pi/services.js";
import { reviewFileSchema, type ReviewFile } from "../../pi/types.js";
import { sessionId } from "../../pi/utils.js";
import { RunServices } from "../../runs/services.js";
import type { SandboxSession } from "../../runs/types.js";
import { ACCEPTANCE_FILE_PATH } from "../../task/constants.js";
import { TaskServices } from "../../task/services.js";
import type { TaskBrief } from "../../task/types.js";
import {
  ACCEPTANCE_ARTIFACT_KEY,
  REVIEW_ARTIFACT_KEY,
  REVIEW_PULL_REQUEST_PRICE,
  REVIEW_PULL_REQUEST_SKILL_NAME,
} from "../constants.js";
import {
  thinkingLevelField,
  type ReviewPullRequestInput,
  type ReviewTarget,
} from "../types.js";
import {
  acceptanceArtifact,
  judgedRows,
  midTaskMessages,
  modelDescription,
  placeComments,
  refineThinkingLevel,
  reviewBody,
  reviewReport,
  taskKey,
} from "../utils.js";

export const reviewPullRequestInputSchema = z
  .object({
    repository: z
      .string()
      .regex(REPOSITORY_PATTERN)
      .optional()
      .describe(
        'The GitHub repository the pull request belongs to, as "owner/name", which a schedule on pull_request_opened leaves out',
      ),
    pullRequest: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "The open pull request's number, from the repository itself rather than a fork, which a schedule on " +
          "pull_request_opened leaves out",
      ),
    model: z
      .enum(SUPPORTED_MODELS)
      .default(DEFAULT_MODEL)
      .describe(modelDescription("The model that reviews")),
    thinkingLevel: thinkingLevelField,
  })
  .refine(
    ({ repository, pullRequest }) =>
      (repository === undefined) === (pullRequest === undefined),
    { message: "Set both repository and pullRequest, or neither." },
  )
  .superRefine(refineThinkingLevel);

const description = () => {
  const skillRenderer = new MarkdownPromptRenderer();

  skillRenderer.section(REVIEW_PULL_REQUEST_SKILL_NAME, (section) => {
    section
      .subsection("Description", (subsection) => {
        subsection.text(
          "Checks out an open pull request in a cloud sandbox, has a coding agent review it for " +
            "bugs, security problems, missing tests and breaking changes, running the " +
            "repository's tests where they help, and posts the review on GitHub with inline " +
            "comments. The review is posted as the requester's GitHub account through the " +
            "agent's GitHub App, and only ever comments: it never approves or requests changes. " +
            "Nothing is pushed. The task's text may add what to focus on. Attach a ledger.json, " +
            '{"rows":[{"id":"r1","text":"..."}]}, to also have the pull request judged against ' +
            "each of those acceptance rows. Other attachments, such as a design doc or a spec, are " +
            "given to the coding agent as files to read. A follow-up, with " +
            "follows set to this task's id, such as to review the pull request again after a " +
            "push, continues the conversation of the review it follows up on while it's kept.",
        );
      })
      .subsection("Scheduling", (subsection) => {
        subsection.unorderedList(
          "To review each pull request as it's opened, propose a trigger schedule instead of a one-off task",
          (list) => {
            list
              .bullet(
                `Set trigger {"name":"${PULL_REQUEST_OPENED_TRIGGER_NAME}","config":{"repository":"owner/name"}}, ` +
                  'and input {} or {"model":"..."}, leaving out repository and pullRequest, since each run reviews the pull request its event names.',
              )
              .bullet(
                "Drafts are reviewed once they're marked ready for review. Add \"includeDrafts\": true to the config to review them when they're opened instead.",
              )
              .bullet(
                "Set a budget, such as a maxRuns per day, to cap how many pull requests are reviewed.",
              );
          },
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          `review.md, under the artifact key "${REVIEW_ARTIFACT_KEY}", with the posted review's ` +
            `link, its summary and its comments. Up to ${MAX_REVIEW_COMMENTS} comments on lines ` +
            "the pull request changed are posted inline, and the rest go in the review's body. " +
            `With a ledger.json attached, also acceptance.json, under the artifact key "${ACCEPTANCE_ARTIFACT_KEY}": ` +
            '{"rows":[{"id":"r1","met":true,"reason":"..."}]}, with an entry for every attached row, ' +
            "which review.md repeats and the posted review doesn't. " +
            midTaskMessages(),
        );
      });
  });

  return skillRenderer.render();
};

export const reviewPullRequest = defineSkill({
  name: REVIEW_PULL_REQUEST_SKILL_NAME,
  description: description(),
  price: REVIEW_PULL_REQUEST_PRICE,
  connections: [githubOAuth],
  input: reviewPullRequestInputSchema,
  runsAs: ["oneOff", "trigger"],
  resumable: true,
  triggers: {
    [PULL_REQUEST_OPENED_TRIGGER_NAME]:
      GitHubServices.pullRequestOpenedTrigger(),
  },
  consider: ({ input: { repository }, trigger }) => {
    const triggerUsage =
      `trigger {"name":"${PULL_REQUEST_OPENED_TRIGGER_NAME}","config":{"repository":"owner/name"}} ` +
      'and input {} or {"model":"..."}';

    if (trigger !== undefined) {
      if (repository !== undefined) {
        return reject(
          `Each run on "${PULL_REQUEST_OPENED_TRIGGER_NAME}" reviews the pull request its event names, so leave repository and pullRequest out of the input: set ${triggerUsage}.`,
        );
      }

      return trigger.config.includeForks === true
        ? reject(
            "Pull requests from forks can't be reviewed, since only the repository's own branches are checked out, so leave includeForks out of the config.",
          )
        : accept();
    }

    return repository === undefined
      ? reject(
          `A one-off "${REVIEW_PULL_REQUEST_SKILL_NAME}" task needs repository and pullRequest in its input.`,
        )
      : accept();
  },
  perform: async (task) => {
    const { input } = task;

    const { repository: fullName, pullRequest } = reviewTarget(
      task.event?.data,
      input,
    );

    const { token, repository } = await RunServices.reachRepository(
      task,
      { repository: fullName, model: input.model },
      "read",
    );

    const repositoryRef = parseRepository(repository.fullName);

    const plan = await RunServices.planBranches(
      task,
      token,
      repositoryRef,
      repository.defaultBranch,
      { pullRequest },
    );

    const brief = await TaskServices.brief(task, { attachments: "all" });

    const session: SandboxSession = {
      token,
      repository,
      plan,
      model: input.model,
      thinkingLevel: input.thinkingLevel,
      job: "review",
      session: {
        id: sessionId(task.id),
        forkFrom: task.previous && sessionId(task.previous.id),
      },
      continues: task.previous?.id,
      keepsLedger: brief.ledger !== undefined,
      maxPullRequests: 1,
      brief,
    };

    await RunServices.inSandbox(task, session, async (sandbox, resumption) => {
      const { checkpoint } = resumption;

      if (checkpoint?.reviewUrl !== undefined && checkpoint.review) {
        const { reviewUrl, review, acceptance } = checkpoint;

        await sandbox.deliverOutputs(task);

        await deliverReview(task, brief, {
          reviewUrl,
          review,
          ...(acceptance && { acceptance }),
        });

        return;
      }

      const { checkoutSha: commitId } = sandbox.checkpoint;

      const prompt = PiServices.openingPrompt(
        PiServices.taskPrompt(session.job, session.brief),
        resumption,
        await sandbox.continuesEarlierSession(),
      );

      const run = await task.step(
        `Reviewing #${pullRequest} with ${input.model}`,
        async () => {
          const reviewed = await RunServices.code(task, sandbox, prompt);

          if (reviewed.failure) {
            throw new Error(`The review failed: ${reviewed.failure}`);
          }

          return reviewed;
        },
        { done: `Reviewed #${pullRequest} with ${input.model}` },
      );

      const review = await sandbox.readJsonFile(
        REVIEW_FILE_PATH,
        reviewFileSchema,
      );

      if (review === undefined) {
        throw new Error(
          `The review ended without a valid review.json.\n\n${run.summary}`,
        );
      }

      const acceptance =
        brief.ledger &&
        (await sandbox.readJsonFile(ACCEPTANCE_FILE_PATH, acceptanceSchema));

      const reviewUrl = await task.step(
        `Posting the review on #${pullRequest}`,
        async () =>
          postReview(
            await task.credentials(githubOAuth),
            repositoryRef,
            pullRequest,
            commitId,
            review,
          ),
        { done: `Posted the review on #${pullRequest}` },
      );

      const posted: PostedReview = {
        reviewUrl,
        review,
        ...(acceptance && { acceptance }),
      };

      await TaskCheckpointCommands.saveReview(taskKey(task), posted);
      await sandbox.deliverOutputs(task);
      await deliverReview(task, brief, posted);
    });
  },
});

const deliverReview = async (
  task: IncomingTask,
  { ledger }: TaskBrief,
  { reviewUrl, review, acceptance }: PostedReview,
) => {
  const rows = ledger && judgedRows(ledger, acceptance);

  await task.deliver(reviewReport(reviewUrl, review, rows));

  if (rows) {
    await task.deliver(acceptanceArtifact(acceptanceOf(rows)));
  }
};

const reviewTarget = (
  opened: GitHubPullRequestData | undefined,
  { repository, pullRequest }: ReviewPullRequestInput,
): ReviewTarget => {
  if (opened !== undefined) {
    return { repository: opened.repository, pullRequest: opened.number };
  }

  // INVARIANT: only a one-off task runs without an event, and `consider` refuses one without a
  // repository, which the input schema only takes together with a pull request.
  return { repository: repository!, pullRequest: pullRequest! };
};

const postReview = async (
  token: string,
  repository: RepositoryRef,
  number: number,
  commitId: string,
  { summary, comments }: ReviewFile,
) => {
  const changedLines = await GitHubServices.listChangedLines(
    token,
    repository,
    number,
  );

  const { inline, folded } = placeComments(comments, changedLines);

  try {
    return await GitHubServices.createReview(token, repository, number, {
      commitId,
      body: reviewBody(summary, folded),
      comments: inline,
    });
  } catch (error) {
    if (!isUnprocessable(error) || inline.length === 0) {
      throw error;
    }

    // WARNING: GitHub refuses the whole review when it can't place one comment, so the retry moves every comment into the body.
    return GitHubServices.createReview(token, repository, number, {
      commitId,
      body: reviewBody(summary, comments),
      comments: [],
    });
  }
};
