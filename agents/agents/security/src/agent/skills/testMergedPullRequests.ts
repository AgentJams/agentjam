import { MarkdownPromptRenderer } from "@4arch/strompt";
import type { IncomingTask } from "@agentjam/sdk";
import { BlackBoxServices } from "../../blackbox/services.js";
import { mergedChangesInputSchema } from "../../blackbox/types.js";
import { githubOAuth } from "../../connections/constants.js";
import { CODER_AGENT_NAME } from "../../fixes/constants.js";
import { FixServices } from "../../fixes/services.js";
import { MERGED_PR_TRIGGER_NAME } from "../../github/constants.js";
import { GitHubServices } from "../../github/services.js";
import type { DeploymentOutcome, MergedChanges } from "../../github/types.js";
import { BLACK_BOX_SKILL_NAME, MERGED_PR_SKILL_NAME } from "../constants.js";
import { defineSkill } from "../types.js";
import { considerTest } from "../utils.js";

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(MERGED_PR_SKILL_NAME, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Black-box tests a website each time a pull request is merged into its GitHub repository's " +
            "default branch, focusing on what the pull request changed.",
        );
      })
      .subsection("Scheduling", (subsection) => {
        subsection.unorderedList(
          "Propose it as a trigger schedule, never as a one-off task",
          (rules) => {
            rules
              .bullet(
                `Set trigger {"name":"${MERGED_PR_TRIGGER_NAME}","config":{"repository":"owner/name"}}`,
              )
              .bullet(
                'Optionally add "deploymentEnvironment", such as "production", to the config, so each ' +
                  "run waits for the merge commit to deploy there before testing",
              )
              .bullet(
                "Set a budget, such as a maxRuns per day, to cap how many merges are tested",
              );
          },
        );
      })
      .subsection("Pull Requests", (subsection) => {
        subsection.text(
          `With "openPullRequest": true, each run that finds bugs or vulnerabilities fixable in code has ` +
            `${CODER_AGENT_NAME} open a pull request fixing them against the merged pull request's base branch.`,
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          `Each run delivers a security-report.md and the files beside it, as "${BLACK_BOX_SKILL_NAME}" ` +
            "does, covering the merged pull request named by the run's event. With openPullRequest, it then " +
            "delivers a pull-request.md with the fix's pull request, or why none was opened.",
        );
      });
  });

  return renderer.render();
};

export const testMergedPullRequests = defineSkill({
  name: MERGED_PR_SKILL_NAME,
  description: description(),
  input: mergedChangesInputSchema,
  runsAs: ["trigger"],
  connections: [githubOAuth],
  triggers: {
    [MERGED_PR_TRIGGER_NAME]: GitHubServices.mergedPullRequestTrigger(),
  },
  price: {
    model: "cost_plus",
    currency: "usd",
    markupBps: 500,
  },
  delegates: (proposal) => FixServices.pickDelegates(proposal),
  consider: (proposal, { loginCheckModel }) =>
    considerTest(loginCheckModel, proposal),
  perform: async (task, { modelFor, agent }) => {
    const { input } = task;
    const { url, instructions, login, secondLogin, openPullRequest } = input;
    const model = modelFor(input.model);

    const token = await task.credentials(githubOAuth);

    const changes = await task.step(
      "Reading the merged pull request",
      () => GitHubServices.loadMergedChanges(token, task.event.data),
      { done: "Read the merged pull request" },
    );

    const deployment = await awaitDeployment(task, token, changes);

    const { report } = await BlackBoxServices.runBlackBoxTest(model, task, {
      url,
      instructions,
      login,
      secondLogin,
      changes,
      ...(deployment === undefined ? {} : { deployment }),
    });

    if (!openPullRequest) {
      return;
    }

    return FixServices.openFixPullRequest(model, task, agent, {
      report,
      changes,
      model: input.model,
    });
  },
});

const awaitDeployment = async (
  task: IncomingTask,
  token: string,
  { repository, mergeCommitSha }: MergedChanges,
): Promise<DeploymentOutcome | undefined> => {
  const environment = await GitHubServices.deploymentEnvironmentOf(
    task.scheduleId,
  );

  if (environment === undefined || mergeCommitSha === null) {
    return undefined;
  }

  return task.step(
    `Waiting for the merge commit to deploy to ${environment}`,
    () =>
      GitHubServices.awaitDeployment(
        token,
        repository,
        mergeCommitSha,
        environment,
        task.signal,
      ),
    { done: `Waited for the merge commit to deploy to ${environment}` },
  );
};
