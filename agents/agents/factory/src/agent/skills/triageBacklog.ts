import { MarkdownPromptRenderer } from "@4arch/strompt";
import type { Delegate, Proposal } from "@agentjam/sdk";
import { BacklogServices } from "../../backlog/services.js";
import { backlogInputSchema, type BacklogInput } from "../../backlog/types.js";
import {
  CODER_AGENT_NAME,
  INVESTIGATE_DELEGATE,
  PULL_REQUEST_DELEGATES,
} from "../../coder/constants.js";
import { githubOAuth } from "../../connections/constants.js";
import {
  TRIAGE_BACKLOG_PRICE,
  TRIAGE_BACKLOG_SKILL_NAME,
} from "../constants.js";
import { defineSkill } from "../types.js";
import { followThroughDescription } from "../utils.js";

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(TRIAGE_BACKLOG_SKILL_NAME, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Triages a GitHub repository's open issues, each once. Run it as a task, or on a cron schedule " +
            "such as daily, which takes up the newest untriaged issues, at most maxIssues a run. It " +
            "never closes an issue and never creates a label.",
        );
      })
      .subsection("What it does with an issue", (subsection) => {
        subsection.unorderedList("In this order", (steps) => {
          steps
            .bullet(
              "Duplicates: an issue whose stack trace has the fingerprint of an earlier issue, or of an " +
                "incident the factory handles, gets a comment naming the original and the repository's " +
                "duplicate label. An issue that only reads like another gets a comment saying it may be one",
            )
            .bullet(
              "Labels: the repository's existing labels that fit are added",
            )
            .bullet(
              `Unclear bugs: ${CODER_AGENT_NAME} is asked to reproduce them, and what it found is ` +
                "commented on the issue, for at most maxInvestigations issues a run",
            )
            .bullet(
              `Clear, easy bugs and chores: ${CODER_AGENT_NAME} opens a pull request that closes the ` +
                "issue, as for an issue assigned to the factory, for at most maxFixes issues a run. With " +
                "fixLabel, only issues a maintainer gave that label",
            );
        });
      })
      .subsection("Follow-through", (subsection) => {
        subsection.text(followThroughDescription());
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          "backlog.md with what was done with each issue, and what was left for the next run.",
        );
      });
  });

  return renderer.render();
};

export const triageBacklog = defineSkill({
  name: TRIAGE_BACKLOG_SKILL_NAME,
  description: description(),
  input: backlogInputSchema,
  connections: [githubOAuth],
  price: TRIAGE_BACKLOG_PRICE,
  delegates: (proposal) => pickDelegates(proposal),
  perform: (task, { modelFor, agent }) => {
    const { input } = task;

    return BacklogServices.triage(modelFor(input.model), task, agent, input);
  },
});

const pickDelegates = ({
  input: { maxInvestigations, maxFixes },
}: Proposal<BacklogInput>): Delegate[] => {
  // INVARIANT: a run that may start no reproduction or no fix doesn't ask for the coder skill it
  // would start them with.
  return [
    ...(maxInvestigations > 0 ? [INVESTIGATE_DELEGATE] : []),
    ...(maxFixes > 0 ? PULL_REQUEST_DELEGATES : []),
  ];
};
