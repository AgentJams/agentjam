import { MarkdownPromptRenderer } from "@4arch/strompt";
import type { Delegate, Proposal } from "@agentjam/sdk";
import { BugReportServices } from "../../bugReports/services.js";
import {
  bugReportInputSchema,
  type BugReportInput,
} from "../../bugReports/types.js";
import {
  CODER_AGENT_NAME,
  INVESTIGATE_DELEGATE,
  PULL_REQUEST_DELEGATES,
} from "../../coder/constants.js";
import { githubOAuth } from "../../connections/constants.js";
import { LogServices } from "../../logs/services.js";
import {
  INCIDENT_PRICE,
  INVESTIGATE_BUG_REPORT_SKILL_NAME,
} from "../constants.js";
import { defineSkill } from "../types.js";
import {
  evidenceDescription,
  followThroughDescription,
  sandboxFilesDescription,
} from "../utils.js";

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(INVESTIGATE_BUG_REPORT_SKILL_NAME, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          `Has ${CODER_AGENT_NAME} investigate a bug report, the task's text and attachments, against a ` +
            "GitHub repository's code. When it's a real bug, files a GitHub issue with the root cause, and " +
            `when the root cause is found with at least medium confidence, has ${CODER_AGENT_NAME} open a ` +
            "pull request that fixes it and closes the issue. Reports of a problem the factory already " +
            "handles in the same repository are counted on its issue instead of investigated again.",
        );
      })
      .subsection("Evidence", (subsection) => {
        subsection
          .text(evidenceDescription("the logs the input chooses"))
          .text(followThroughDescription());
      })
      .subsection("Follow-ups", (subsection) => {
        subsection.text(
          "Works as a follow-up of a mail agent's run: the email.json attachment it passes on " +
            '({"messageId","from","to","subject","date","bodyText","labels"}) is read as the report, and ' +
            "the same email is never handled twice. Text attachments such as logs are read too.",
        );
      })
      .subsection("Attached files", (subsection) => {
        subsection.text(
          "The files attached to the task and the tasks it follows up on, all but email.json, go to " +
            `${CODER_AGENT_NAME} as they are. With logs chosen, they're also read in the evidence sandbox. ` +
            sandboxFilesDescription(),
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          "investigation.md with the root cause, or the incident that already covers the report, then " +
            "pull-request.md with the fix's pull request, or why none was opened.",
        );
      });
  });

  return renderer.render();
};

export const investigateBugReport = defineSkill({
  name: INVESTIGATE_BUG_REPORT_SKILL_NAME,
  description: description(),
  input: bugReportInputSchema,
  runsAs: ["oneOff"],
  connections: [githubOAuth],
  price: INCIDENT_PRICE,
  delegates: (proposal) => pickDelegates(proposal),
  perform: (task, { modelFor, agent }) => {
    const { input } = task;

    return BugReportServices.investigateBugReport(
      modelFor(input.model),
      task,
      agent,
      input,
    );
  },
});

const pickDelegates = ({
  input: { openPullRequest, logs },
}: Proposal<BugReportInput>): Delegate[] => [
  INVESTIGATE_DELEGATE,
  ...(openPullRequest ? PULL_REQUEST_DELEGATES : []),
  ...LogServices.searchDelegates(logs),
];
