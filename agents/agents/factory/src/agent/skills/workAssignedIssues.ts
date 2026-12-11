import { MarkdownPromptRenderer } from "@4arch/strompt";
import { BoardServices } from "../../boards/services.js";
import { githubIssuesInputSchema } from "../../boards/types.js";
import {
  CODER_AGENT_NAME,
  PULL_REQUEST_DELEGATES,
} from "../../coder/constants.js";
import { githubOAuth } from "../../connections/constants.js";
import { ISSUE_ASSIGNED_TRIGGER_NAME } from "../../github/constants.js";
import { GitHubServices } from "../../github/services.js";
import {
  INCIDENT_PRICE,
  WORK_ASSIGNED_ISSUES_SKILL_NAME,
} from "../constants.js";
import { defineSkill } from "../types.js";
import { followThroughDescription } from "../utils.js";

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(WORK_ASSIGNED_ISSUES_SKILL_NAME, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Each time an issue of a GitHub repository is assigned to the configured user, such as a bot " +
            `account, or labeled with the configured label, has ${CODER_AGENT_NAME} open a pull request ` +
            "that resolves it and closes it, comments the pull request on the issue, and moves the issue's " +
            "card on a GitHub project's board. Closed issues, and issues describing a problem the factory " +
            `already handles in the repository, get no new pull request. ${followThroughDescription()}`,
        );
      })
      .subsection("Scheduling", (subsection) => {
        subsection.unorderedList(
          "Propose it as a trigger schedule, never as a one-off task",
          (rules) => {
            rules
              .bullet(
                `Set trigger {"name":"${ISSUE_ASSIGNED_TRIGGER_NAME}","config":{"repository":"owner/name",` +
                  '"label"?,"assignee"?,"pollIntervalMinutes"?}}, with label, assignee or both',
              )
              .bullet(
                "The repository is checked for new assignments every pollIntervalMinutes, 1 by default, " +
                  "and assignments made before the schedule started never fire",
              );
          },
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          "Each run delivers pull-request.md with the pull request, or why none was opened.",
        );
      });
  });

  return renderer.render();
};

export const workAssignedIssues = defineSkill({
  name: WORK_ASSIGNED_ISSUES_SKILL_NAME,
  description: description(),
  input: githubIssuesInputSchema,
  runsAs: ["trigger"],
  connections: [githubOAuth],
  triggers: {
    [ISSUE_ASSIGNED_TRIGGER_NAME]: GitHubServices.assignedIssueTrigger(),
  },
  price: INCIDENT_PRICE,
  delegates: PULL_REQUEST_DELEGATES,
  perform: (task, { modelFor, agent }) => {
    const { input } = task;

    return BoardServices.workGitHubIssue(
      modelFor(input.model),
      task,
      agent,
      input,
    );
  },
});
