import { MarkdownPromptRenderer } from "@4arch/strompt";
import { BoardServices } from "../../boards/services.js";
import { jiraIssuesInputSchema } from "../../boards/types.js";
import {
  CODER_AGENT_NAME,
  PULL_REQUEST_DELEGATES,
} from "../../coder/constants.js";
import { atlassianOAuth } from "../../connections/constants.js";
import { ISSUE_ASSIGNED_TRIGGER_NAME } from "../../github/constants.js";
import { JiraServices } from "../../jira/services.js";
import {
  INCIDENT_PRICE,
  WORK_ASSIGNED_JIRA_ISSUES_SKILL_NAME,
} from "../constants.js";
import { defineSkill } from "../types.js";
import { followThroughDescription } from "../utils.js";

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(WORK_ASSIGNED_JIRA_ISSUES_SKILL_NAME, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Each time an issue of a Jira Cloud project is assigned to the configured user, such as a bot " +
            `account, or labeled with the configured label, has ${CODER_AGENT_NAME} open a pull request ` +
            "against the GitHub repository the input names that resolves it, comments the pull request on " +
            "the issue, and transitions the issue through its workflow. Done issues, and issues describing " +
            `a problem the factory already handles in the repository, get no new pull request. ${followThroughDescription()}`,
        );
      })
      .subsection("Scheduling", (subsection) => {
        subsection.unorderedList(
          "Propose it as a trigger schedule, never as a one-off task",
          (rules) => {
            rules
              .bullet(
                `Set trigger {"name":"${ISSUE_ASSIGNED_TRIGGER_NAME}","config":{"site":"acme.atlassian.net",` +
                  '"project":"SHOP","label"?,"assigneeAccountId"?,"pollIntervalMinutes"?}}, with label, ' +
                  "assigneeAccountId or both",
              )
              .bullet(
                "The project is checked for new assignments every pollIntervalMinutes, 1 by default, and " +
                  "assignments made before the schedule started never fire",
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

export const workAssignedJiraIssues = defineSkill({
  name: WORK_ASSIGNED_JIRA_ISSUES_SKILL_NAME,
  description: description(),
  input: jiraIssuesInputSchema,
  runsAs: ["trigger"],
  connections: [atlassianOAuth],
  triggers: {
    [ISSUE_ASSIGNED_TRIGGER_NAME]: JiraServices.assignedIssueTrigger(),
  },
  price: INCIDENT_PRICE,
  delegates: PULL_REQUEST_DELEGATES,
  perform: (task, { modelFor, agent }) => {
    const { input } = task;

    return BoardServices.workJiraIssue(
      modelFor(input.model),
      task,
      agent,
      input,
    );
  },
});
