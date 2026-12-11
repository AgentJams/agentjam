import { MarkdownPromptRenderer } from "@4arch/strompt";
import { accept, defineSkill, isIntervalAtLeast, reject } from "@agentjam/sdk";
import { z } from "zod";
import { githubOAuth } from "../../connections/constants.js";
import { ConversationCommands } from "../../conversations/commands.js";
import { GitHubServices } from "../../github/services.js";
import { parseRepository } from "../../github/utils.js";
import { MAINTENANCE_FOCUSES } from "../../pi/constants.js";
import { PiServices } from "../../pi/services.js";
import type { MaintenanceFocus } from "../../pi/types.js";
import { sessionId } from "../../pi/utils.js";
import { ReviewWatchServices } from "../../reviews/services.js";
import { RunServices } from "../../runs/services.js";
import { HOUR_MS } from "../../triggers/constants.js";
import {
  ACCEPTANCE_ARTIFACT_KEY,
  BRANCH_PREFIX,
  IMPLEMENT_CHANGE_SKILL_NAME,
  MAINTAIN_REPOSITORY_PRICE,
  MAINTAIN_REPOSITORY_SKILL_NAME,
  MIN_MAINTENANCE_INTERVAL_HOURS,
  MONITOR_REVIEWS_SKILL_NAME,
  PULL_REQUEST_INFO_ARTIFACT_KEY,
} from "../constants.js";
import {
  changeInputFields,
  type ChangeContext,
  type ChangeOccasion,
  type SkippedRun,
} from "../types.js";
import {
  midTaskMessages,
  refineThinkingLevel,
  reviewSubscriptionNote,
} from "../utils.js";

export const maintainRepositoryInputSchema = z
  .object({
    repository: changeInputFields.repository,
    baseBranch: changeInputFields.baseBranch,
    focus: z
      .enum(MAINTENANCE_FOCUSES)
      .optional()
      .describe(
        "The one kind of upkeep to do: upgrading a dependency, repairing a flaky test, or adding missing tests. " +
          "Left out, the agent does the first of flaky tests, dependencies and coverage that the repository needs",
      ),
    model: changeInputFields.model,
    thinkingLevel: changeInputFields.thinkingLevel,
    monitorCi: changeInputFields.monitorCi,
    draft: changeInputFields.draft,
    labels: changeInputFields.labels,
  })
  .superRefine(refineThinkingLevel);

const description = () => {
  const skillRenderer = new MarkdownPromptRenderer();

  skillRenderer.section(MAINTAIN_REPOSITORY_SKILL_NAME, (section) => {
    section
      .subsection("Description", (subsection) => {
        subsection.text(
          "Does one piece of upkeep on a GitHub repository in a cloud sandbox and opens one " +
            "pull request with it: repairing a test that fails intermittently by fixing its " +
            "cause, upgrading a dependency after reading what changed between the two " +
            "versions, or adding the tests that code that matters is missing. The input's " +
            "focus picks the kind, and without it the agent does the first of those the " +
            "repository needs. The task's text may add notes, such as packages to leave " +
            "alone. Works on any repository the requester's GitHub account can push to once " +
            "they grant the agent's GitHub App access to it. A follow-up, with follows set to an " +
            "earlier task's id, gets that task's request and results as files and continues its " +
            "conversation while it's kept.",
        );
      })
      .subsection("Schedule", (subsection) => {
        subsection.text(
          "Runs as a one-off task or on a cron, at most once a day, such as weekly with " +
            '{"expression":"0 6 * * 1"}. Each run opens at most one pull request, and a ' +
            "scheduled run does nothing, at no cost, while the upkeep pull request an earlier " +
            "run opened is still open. It has no triggers.",
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          `What "${IMPLEMENT_CHANGE_SKILL_NAME}" delivers: pull-request.md, with the pull ` +
            "request's link, what was done and why, what was verified and what was seen and " +
            "left for a later run, or the reason nothing needed doing, delivered again once " +
            "CI ends with monitorCi; pull-request.json, under the artifact key " +
            `"${PULL_REQUEST_INFO_ARTIFACT_KEY}": {"repository":"owner/name","number":2,"url":"...","branch":"..."}; ` +
            `and acceptance.json, under "${ACCEPTANCE_ARTIFACT_KEY}". ` +
            midTaskMessages(),
        );
      })
      .subsection("Review comments", (subsection) => {
        subsection.text(reviewSubscriptionNote());
      });
  });

  return skillRenderer.render();
};

export const maintainRepository = defineSkill({
  name: MAINTAIN_REPOSITORY_SKILL_NAME,
  description: description(),
  price: MAINTAIN_REPOSITORY_PRICE,
  connections: [githubOAuth],
  input: maintainRepositoryInputSchema,
  resumable: true,
  subscribes: ReviewWatchServices.subscription(MONITOR_REVIEWS_SKILL_NAME),
  consider: ({ cron }) =>
    cron === undefined ||
    isIntervalAtLeast(cron, MIN_MAINTENANCE_INTERVAL_HOURS * HOUR_MS)
      ? accept()
      : reject(
          `"${MAINTAIN_REPOSITORY_SKILL_NAME}" runs at most once a day, but "${cron.expression}" runs more often. Use a cron such as "0 6 * * 1", which runs weekly.`,
        ),
  perform: (task) => {
    const { focus, ...input } = task.input;

    return RunServices.changeRepository(
      task,
      { ...input, maxPullRequests: 1 },
      (context) => maintenanceOccasion(context, focus),
    );
  },
});

/**
 * Prepares a Maintain Repository task, which works on a branch of its own and so opens at most
 * one pull request. A scheduled run does nothing while the upkeep pull request an earlier run
 * opened is still open, so upkeep nobody merges doesn't pile up.
 *
 * @param context The task, the requester's token, the repository and the task's input.
 * @param focus The one kind of upkeep the requester chose, if any.
 * @return What the task works from, or that an earlier upkeep pull request is still open, which
 * only a scheduled run's first attempt checks.
 */
const maintenanceOccasion = async (
  { task, token, repository, input, brief }: ChangeContext,
  focus: MaintenanceFocus | undefined,
): Promise<ChangeOccasion | SkippedRun> => {
  const ref = parseRepository(repository.fullName);

  const recorded =
    task.scheduleId === undefined || task.resumed
      ? undefined
      : await ConversationCommands.findLatest({
          principal: task.principal,
          repositoryId: repository.id,
          purpose: "maintenance",
        });

  const open =
    recorded?.branch.startsWith(BRANCH_PREFIX) &&
    (await GitHubServices.findOpenPullRequest(token, ref, recorded.branch));

  if (recorded && open && open.number === recorded.pullRequest) {
    return {
      skipped: `Nothing was done: the last upkeep pull request, ${open.url}, is still open. Once it's merged or closed, the next run takes the next piece of upkeep.`,
    };
  }

  return {
    brief,
    plan: await RunServices.planBranches(
      task,
      token,
      ref,
      repository.defaultBranch,
      input,
    ),
    session: {
      id: sessionId(task.id),
      forkFrom: task.previous && sessionId(task.previous.id),
    },
    prompt: PiServices.maintenancePrompt(focus, brief),
    purpose: "maintenance",
    linkIssue: undefined,
    ciFailures: [],
  };
};
