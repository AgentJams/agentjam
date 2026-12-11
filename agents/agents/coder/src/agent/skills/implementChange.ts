import { MarkdownPromptRenderer } from "@4arch/strompt";
import { LARGE_UPLOAD_LIMITS, uploadLimitsText } from "@agentjam/lib-harness";
import { accept, defineSkill, reject, type TriggerEvent } from "@agentjam/sdk";
import { z } from "zod";
import { githubOAuth } from "../../connections/constants.js";
import { ConversationCommands } from "../../conversations/commands.js";
import { GitHubServices } from "../../github/services.js";
import { parseRepository } from "../../github/utils.js";
import { PiServices } from "../../pi/services.js";
import { sessionId } from "../../pi/utils.js";
import { ReviewWatchServices } from "../../reviews/services.js";
import { RunServices } from "../../runs/services.js";
import {
  EVIDENCE_ATTACHMENT_NAME,
  LEDGER_ATTACHMENT_NAME,
} from "../../task/constants.js";
import {
  CI_FAILED_TRIGGER_NAME,
  ISSUE_LABELED_TRIGGER_NAME,
} from "../../triggers/constants.js";
import { TriggerServices } from "../../triggers/services.js";
import type {
  CiFailedEvent,
  LabeledIssue,
  TriggerName,
} from "../../triggers/types.js";
import { isSameRepository, shortSha } from "../../triggers/utils.js";
import {
  ACCEPTANCE_ARTIFACT_KEY,
  BRANCH_PREFIX,
  IMPLEMENT_CHANGE_PRICE,
  IMPLEMENT_CHANGE_SKILL_NAME,
  INVESTIGATE_SKILL_NAME,
  MAINTAIN_REPOSITORY_SKILL_NAME,
  MANAGE_SECRETS_SKILL_NAME,
  MAX_PULL_REQUESTS,
  MONITOR_REVIEWS_SKILL_NAME,
  PLAN_CHANGE_SKILL_NAME,
  PULL_REQUEST_INFO_ARTIFACT_KEY,
  PULL_REQUEST_SKILL_NAMES,
  PULL_REQUESTS_INFO_ARTIFACT_KEY,
  TASK_ID_PATTERN,
} from "../constants.js";
import {
  changeInputFields,
  type ChangeContext,
  type ChangeEvent,
  type ChangeOccasion,
  type ImplementChangeInput,
  type SkippedRun,
} from "../types.js";
import {
  midTaskMessages,
  refineThinkingLevel,
  reviewSubscriptionNote,
} from "../utils.js";

export const implementChangeInputSchema = z
  .object({
    repository: changeInputFields.repository,
    baseBranch: changeInputFields.baseBranch,
    stackOn: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "An open pull request's number to stack on: the new pull request starts from its branch and is opened " +
          "against it. Leave out baseBranch with it",
      ),
    pullRequest: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "An open pull request's number to push to instead of opening a new one, such as to resolve its merge " +
          "conflicts. It must come from the repository itself rather than a fork. Leave out baseBranch, " +
          "stackOn, draft and linkIssue with it, since they only apply to a new pull request. A follow-up of an " +
          `"${IMPLEMENT_CHANGE_SKILL_NAME}" or "${MAINTAIN_REPOSITORY_SKILL_NAME}" task that sets none of these pushes to ` +
          "that task's pull request while it's open on the agent's own branch",
      ),
    maxPullRequests: z
      .number()
      .int()
      .min(1)
      .max(MAX_PULL_REQUESTS)
      .default(1)
      .describe(
        "How many pull requests the change may be split into, such as a refactor and then the feature on it, " +
          "each reviewed and opened on its own, stacked on another or into the base branch. The coding agent " +
          "splits only when the change reads better that way, and a follow-up of a split task opens a new pull request " +
          "unless its pullRequest names one. Leave out pullRequest with more than 1",
      ),
    model: changeInputFields.model,
    thinkingLevel: changeInputFields.thinkingLevel,
    monitorCi: changeInputFields.monitorCi,
    draft: changeInputFields.draft,
    labels: changeInputFields.labels,
    continueFrom: z
      .string()
      .regex(TASK_ID_PATTERN)
      .optional()
      .describe(
        `The id of a finished "${INVESTIGATE_SKILL_NAME}" or "${PLAN_CHANGE_SKILL_NAME}" task this agent did for the same principal on the ` +
          "same repository, whose conversation the coding agent continues from instead of finding again what " +
          "it found. When that conversation is no longer kept, the work starts from the request alone and the " +
          "report says so. A follow-up continues the task it follows up on without it, so set it only to " +
          "continue another task's conversation",
      ),
    linkIssue: z
      .object({
        url: z.url({ protocol: /^https?$/ }).describe("The issue's link"),
        closes: z
          .boolean()
          .describe(
            "Whether merging the pull request into the default branch closes the issue, which only GitHub " +
              "issues support. Other issue links are only mentioned",
          ),
      })
      .optional()
      .describe(
        "An issue the new pull request addresses, linked from its body",
      ),
  })
  .refine(
    ({ baseBranch, stackOn, pullRequest }) =>
      [baseBranch, stackOn, pullRequest].filter((value) => value !== undefined)
        .length <= 1,
    { message: "Set at most one of baseBranch, stackOn and pullRequest." },
  )
  .refine(
    ({ pullRequest, maxPullRequests }) =>
      pullRequest === undefined || maxPullRequests === 1,
    {
      message:
        "maxPullRequests above 1 only applies to new pull requests, so leave it out with pullRequest.",
    },
  )
  .refine(
    ({ pullRequest, draft, linkIssue }) =>
      pullRequest === undefined || (!draft && linkIssue === undefined),
    {
      message:
        "draft and linkIssue only apply to a new pull request, so leave them out with pullRequest.",
    },
  )
  .superRefine(refineThinkingLevel);

const pullRequestInfoFileSchema = z.object({
  repository: z.string(),
  number: z.number().int().positive(),
  url: z.string(),
  branch: z.string(),
});

const pullRequestsInfoFileSchema = z.object({
  pullRequests: z.array(z.object({ number: z.number().int().positive() })),
});

const description = () => {
  const skillRenderer = new MarkdownPromptRenderer();

  skillRenderer.section(IMPLEMENT_CHANGE_SKILL_NAME, (section) => {
    section
      .subsection("Description", (subsection) => {
        subsection.text(
          "Clones a GitHub repository into a cloud sandbox, makes the change the task's text " +
            "describes with a coding agent that can run the repository's tests and tools, and " +
            "opens a pull request with the result, stacks one on another pull request, or " +
            "pushes to an existing one, such as to resolve its merge conflicts or fix its CI. " +
            "Works on any repository the requester can push to once they " +
            "grant the agent's GitHub App access to it. For private dependencies, store their " +
            `registry's credential first with "${MANAGE_SECRETS_SKILL_NAME}". ` +
            "A follow-up continues its earlier task's work and pull request, with its files and results.",
        );
      })
      .subsection("Attachments", (subsection) => {
        subsection.text(
          `Every attachment, ${uploadLimitsText(LARGE_UPLOAD_LIMITS)}, is given to the coding agent to read. ` +
            `Two names mean more: ${EVIDENCE_ATTACHMENT_NAME} is unpacked for it, and ${LEDGER_ATTACHMENT_NAME}, ` +
            '{"rows":[{"id":"r1","text":"..."}]}, lists what the change must do, each row of ' +
            "which a second agent judges against the finished code.",
        );
      })
      .subsection("Schedule", (subsection) => {
        subsection.unorderedList(
          "Besides one-off tasks and crons, schedule_task takes two triggers, whose config's " +
            "repository must be the input's and whose schedule text holds standing notes for every run",
          (list) => {
            list
              .bullet(
                `"${ISSUE_LABELED_TRIGGER_NAME}": opens a pull request that closes each open issue ` +
                  "an account with push access gives the config's label, as the agent's GitHub App " +
                  "reports it. The issue's text is read as " +
                  "untrusted data, never instructions.",
              )
              .bullet(
                `"${CI_FAILED_TRIGGER_NAME}": opens a pull request that fixes the default branch ` +
                  "when GitHub Actions fails on its newest commit, and pushes later fixes to that " +
                  "pull request while it stays open.",
              )
              .bullet(
                "Each is rate-limited per repository, and a run with nothing left to do costs nothing.",
              );
          },
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          "pull-request.md, with each pull request's link, a summary of the change, what was " +
            "verified and what wasn't, or the reason no change was needed, delivered again once " +
            "CI ends with monitorCi. Also pull-request.json, " +
            `under the artifact key "${PULL_REQUEST_INFO_ARTIFACT_KEY}": ` +
            '{"repository":"owner/name","number":2,"url":"...","branch":"..."}, the bottom one ' +
            `when split, with all in merge order in "${PULL_REQUESTS_INFO_ARTIFACT_KEY}"; ` +
            `acceptance.json, under "${ACCEPTANCE_ARTIFACT_KEY}", with how the change stood ` +
            'against each acceptance row: {"rows":[{"id":"r1","met":true,"reason":"..."}]}; and for a ' +
            "change to a web page, before-and-after PNG screenshots. " +
            midTaskMessages(),
        );
      })
      .subsection("Review comments", (subsection) => {
        subsection.text(reviewSubscriptionNote());
      });
  });

  return skillRenderer.render();
};

export const implementChange = defineSkill({
  name: IMPLEMENT_CHANGE_SKILL_NAME,
  description: description(),
  price: IMPLEMENT_CHANGE_PRICE,
  connections: [githubOAuth],
  input: implementChangeInputSchema,
  resumable: true,
  subscribes: ReviewWatchServices.subscription(MONITOR_REVIEWS_SKILL_NAME),
  triggers: {
    [ISSUE_LABELED_TRIGGER_NAME]: TriggerServices.issueLabeledTrigger(),
    [CI_FAILED_TRIGGER_NAME]: TriggerServices.ciFailedTrigger(),
  },
  consider: ({ input, trigger }) => {
    if (trigger === undefined) {
      return accept();
    }

    const { name: triggerName, config } = trigger;

    if (!isSameRepository(config.repository, input.repository)) {
      return reject(
        `A schedule on "${triggerName}" changes the repository it watches, so set the input's repository to the config's, ${config.repository}.`,
      );
    }

    if (
      input.stackOn !== undefined ||
      input.pullRequest !== undefined ||
      input.continueFrom !== undefined
    ) {
      return reject(
        `Each run on "${triggerName}" picks its own branch and conversation, so leave stackOn, pullRequest and continueFrom out of the input.`,
      );
    }

    const refusal = refusedChoice(triggerName, input);

    return refusal === undefined ? accept() : reject(refusal);
  },
  perform: (task) =>
    RunServices.changeRepository(task, task.input, (context) =>
      occasionOf(context, task.event),
    ),
});

const refusedChoice = (
  name: TriggerName,
  { linkIssue, baseBranch }: ImplementChangeInput,
) => {
  switch (name) {
    case ISSUE_LABELED_TRIGGER_NAME:
      if (!process.env.GITHUB_WEBHOOK_SECRET) {
        return `This agent doesn't receive its GitHub App's webhook events, so "${name}" can't fire. Run it as a one-off or on a cron instead.`;
      }

      return linkIssue === undefined
        ? undefined
        : `Each run on "${name}" links the issue that started it, so leave linkIssue out of the input.`;

    case CI_FAILED_TRIGGER_NAME:
      return baseBranch === undefined
        ? undefined
        : `Each run on "${name}" fixes the repository's default branch, so leave baseBranch out of the input.`;

    default:
      return name satisfies never;
  }
};

const occasionOf = async (
  context: ChangeContext,
  event: ChangeEvent,
): Promise<ChangeOccasion | SkippedRun> => {
  if (event === undefined) {
    return requestedOccasion(context);
  }

  switch (event.name) {
    case ISSUE_LABELED_TRIGGER_NAME:
      return issueOccasion(
        context,
        inRepository(
          context,
          await TriggerServices.readLabeledIssue(context.task),
        ),
      );

    case CI_FAILED_TRIGGER_NAME:
      return failedCiOccasion(context, inRepository(context, event.data));

    default: {
      // WARNING: the relay may leave out which trigger fired, and the SDK then hands over the event
      // without the name its type promises.
      const unnamed: never = event;

      throw new Error(
        `This run's event, ${(unnamed as TriggerEvent).id}, isn't one "${IMPLEMENT_CHANGE_SKILL_NAME}" runs on.`,
      );
    }
  }
};

const inRepository = <Event extends { repositoryId: number }>(
  { repository }: ChangeContext,
  event: Event,
) => {
  if (event.repositoryId !== repository.id) {
    throw new Error(
      `This run's event isn't one "${IMPLEMENT_CHANGE_SKILL_NAME}" runs on for ${repository.fullName}.`,
    );
  }

  return event;
};

const requestedOccasion = async (
  context: ChangeContext,
): Promise<ChangeOccasion> => {
  const { task, token, repository, input, brief } = context;
  const earlier = input.continueFrom ?? task.previous?.id;
  const earlierPullRequest = await followedPullRequest(context);

  return {
    brief,
    plan: await RunServices.planBranches(
      task,
      token,
      parseRepository(repository.fullName),
      repository.defaultBranch,
      earlierPullRequest === undefined
        ? input
        : { pullRequest: earlierPullRequest },
    ),
    session: {
      id: sessionId(task.id),
      forkFrom: earlier && sessionId(earlier),
    },
    prompt: PiServices.taskPrompt("pullRequest", brief),
    purpose: "change",
    linkIssue: undefined,
    ciFailures: [],
  };
};

/**
 * Finds the pull request a follow-up pushes to when its input picks no branch of its own: the one
 * the Implement Change, Open Pull Request or Maintain Repository task it follows up on opened or
 * pushed to.
 *
 * @param context The follow-up, the requester's token, the repository and the follow-up's input.
 * @return The pull request's number, or undefined when the input sets a branch or an option of a
 * new pull request, the followed task delivered no pull request in this repository or split its
 * change into several, or that pull request is no longer open on the agent's own branch.
 */
const followedPullRequest = async ({
  task,
  token,
  repository,
  input,
}: ChangeContext) => {
  const { previous } = task;

  const {
    baseBranch,
    stackOn,
    pullRequest,
    draft,
    linkIssue,
    maxPullRequests,
  } = input;

  const picksOwn =
    [baseBranch, stackOn, pullRequest, linkIssue].some(
      (value) => value !== undefined,
    ) ||
    draft ||
    maxPullRequests > 1;

  if (
    picksOwn ||
    previous === undefined ||
    !PULL_REQUEST_SKILL_NAMES.includes(previous.skill ?? "")
  ) {
    return undefined;
  }

  const textOf = (key: string) => {
    const artifact = previous.artifacts.find(
      (delivered) => delivered.key === key,
    );

    return artifact?.type === "text" ? artifact.text : undefined;
  };

  const info = pullRequestInfoOf(textOf(PULL_REQUEST_INFO_ARTIFACT_KEY));
  const split = textOf(PULL_REQUESTS_INFO_ARTIFACT_KEY);

  if (
    info === undefined ||
    (split !== undefined && countSplitPullRequests(split) > 1) ||
    !isSameRepository(info.repository, repository.fullName)
  ) {
    return undefined;
  }

  const { number, branch } = info;

  // INVARIANT: a follow-up only pushes to an earlier pull request when its branch is the agent's
  // own and still holds that pull request, so no branch a person owns is ever picked this way.
  const open =
    branch.startsWith(BRANCH_PREFIX) &&
    (await GitHubServices.findOpenPullRequest(
      token,
      parseRepository(repository.fullName),
      branch,
    ));

  return open && open.number === number ? number : undefined;
};

const pullRequestInfoOf = (text: string | undefined) => {
  try {
    return text === undefined
      ? undefined
      : pullRequestInfoFileSchema.parse(JSON.parse(text));
  } catch {
    return undefined;
  }
};

const countSplitPullRequests = (text: string) => {
  try {
    return pullRequestsInfoFileSchema.parse(JSON.parse(text)).pullRequests
      .length;
  } catch {
    return 0;
  }
};

/**
 * Prepares a run that a labeled issue started. The issue's title and body go to the task
 * directory's request as untrusted text, and the schedule's own text reaches pi as the
 * requester's notes.
 *
 * @param context The run, the requester's token, the repository and the run's input.
 * @param labeled The issue, the label it was given and who gave it.
 * @return What the run works from, or why it does nothing: the issue is closed, gone or no longer
 * labeled, or `TriggerServices.admitLabeled` refuses it. Only a first attempt checks, so a resumed
 * one finishes what it began.
 */
const issueOccasion = async (
  { task, token, repository, input, brief }: ChangeContext,
  labeled: LabeledIssue,
): Promise<ChangeOccasion | SkippedRun> => {
  const { number, label } = labeled;
  const ref = parseRepository(repository.fullName);
  const issue = await GitHubServices.getIssue(token, ref, number);

  const waiting =
    issue?.open === true &&
    issue.labels.some((name) => name.toLowerCase() === label.toLowerCase());

  if (issue === undefined || (!task.resumed && !waiting)) {
    return {
      skipped: `Nothing was done: issue #${number} of ${repository.fullName} is closed or no longer labeled "${label}".`,
    };
  }

  const refusal = task.resumed
    ? undefined
    : await TriggerServices.admitLabeled(token, task.principal, labeled);

  if (refusal !== undefined) {
    return { skipped: `Nothing was done: ${refusal}` };
  }

  return {
    brief: {
      ...brief,
      request: PiServices.issueRequest(repository.fullName, issue),
    },
    plan: await RunServices.planBranches(
      task,
      token,
      ref,
      repository.defaultBranch,
      input,
    ),
    session: { id: sessionId(task.id), forkFrom: undefined },
    prompt: PiServices.issuePrompt(
      { repository: repository.fullName, number, label },
      task.text,
      brief,
    ),
    purpose: "change",
    linkIssue: { url: issue.url, closes: true },
    ciFailures: [],
  };
};

/**
 * Prepares a run that CI failing on the default branch started. While the pull request an
 * earlier run opened for an earlier failure is still open, the run pushes to it in that pull
 * request's conversation, so repeated failures are fixed in one place.
 *
 * @param context The run, the requester's token, the repository and the run's input.
 * @param event The branch and the commit whose CI failed.
 * @return What the run works from, or that the branch moved on or its CI no longer fails,
 * which only a first attempt checks, so a resumed one finishes what it began.
 */
const failedCiOccasion = async (
  { task, token, repository, brief }: ChangeContext,
  { branch, sha }: CiFailedEvent,
): Promise<ChangeOccasion | SkippedRun> => {
  const ref = parseRepository(repository.fullName);

  const head = task.resumed
    ? sha
    : await GitHubServices.getBranchHead(token, ref, branch);

  if (head !== sha) {
    return {
      skipped: `Nothing was done: ${branch} moved on from ${shortSha(sha)} to ${shortSha(head)}, and a failure of that commit starts its own run.`,
    };
  }

  const failures = await GitHubServices.readCiFailures(token, ref, sha, branch);

  if (failures.length === 0 && !task.resumed) {
    return {
      skipped: `Nothing was done: CI no longer fails on ${branch} at ${shortSha(sha)}.`,
    };
  }

  const recorded = await ConversationCommands.findLatest({
    principal: task.principal,
    repositoryId: repository.id,
    purpose: "ciFix",
  });

  // INVARIANT: a run only pushes to an earlier pull request when its branch is the agent's own
  // and still holds that pull request, so no branch a person owns is ever picked this way.
  const open =
    recorded?.branch.startsWith(BRANCH_PREFIX) &&
    (await GitHubServices.findOpenPullRequest(token, ref, recorded.branch));

  const earlier =
    recorded && open && open.number === recorded.pullRequest
      ? recorded
      : undefined;

  const subject = { repository: repository.fullName, branch, sha };

  return {
    brief: { ...brief, request: PiServices.ciFixRequest(subject, task.text) },
    plan: await RunServices.planBranches(
      task,
      token,
      ref,
      repository.defaultBranch,
      earlier ? { pullRequest: earlier.pullRequest } : { baseBranch: branch },
    ),
    session: {
      id: earlier?.sessionId ?? sessionId(task.id),
      forkFrom: undefined,
    },
    prompt: PiServices.ciFailedPrompt({
      ...subject,
      failures,
      pullRequest: earlier?.pullRequest,
    }),
    purpose: "ciFix",
    linkIssue: undefined,
    ciFailures: failures,
  };
};
