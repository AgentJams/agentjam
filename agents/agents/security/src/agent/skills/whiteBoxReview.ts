import { MarkdownPromptRenderer } from "@4arch/strompt";
import {
  CHAIN_FILES_NOTE,
  DEFAULT_UPLOAD_LIMITS,
  keptSandboxText,
  uploadLimitsText,
  UploadServices,
} from "@agentjam/lib-harness";
import { modelChoiceSchema } from "@agentjam/lib-models";
import { z } from "zod";
import { githubOAuth } from "../../connections/constants.js";
import { CODER_AGENT_NAME, CODER_DELEGATE } from "../../fixes/constants.js";
import { FixServices } from "../../fixes/services.js";
import { WhiteBoxServices } from "../../whitebox/services.js";
import { branchSchema, repositorySchema } from "../../whitebox/types.js";
import { WHITE_BOX_SKILL_NAME } from "../constants.js";
import { defineSkill } from "../types.js";

const whiteBoxInputSchema = z.object({
  repository: repositorySchema,
  branch: branchSchema,
  instructions: z
    .string()
    .optional()
    .describe(
      "What to look at first, such as a part of the code or a kind of weakness. Without it, the " +
        "whole repository is reviewed as far as the budget reaches",
    ),
  openPullRequest: z
    .boolean()
    .optional()
    .describe(
      `Whether ${CODER_AGENT_NAME} opens a pull request that fixes the findings, against the reviewed branch`,
    ),
  ...modelChoiceSchema(
    undefined,
    "The model that reviews the code, which the coder agent's pull request runs on too",
  ).shape,
});

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(WHITE_BOX_SKILL_NAME, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Reviews the source code of a GitHub repository for security weaknesses by reading it: static " +
            "analysers first, then a model that reads the code with their results as leads, then a " +
            "reviewer shown only each finding and the code it cites, who confirms it or not. Nothing in " +
            "the repository is run, and no website is tested.",
        );
      })
      .subsection("Authorization", (subsection) => {
        subsection.text(
          "The requester's human connects their GitHub account, and the review runs only when that " +
            "account owns or administers the repository. The code is read in a sandbox with no " +
            "network, which is never one a website is tested from.",
        );
      })
      .subsection("Attached files", (subsection) => {
        subsection.text(
          "Attached files, such as a threat model or notes on the code, are copied into the review's sandbox to " +
            `read beside the code, ${uploadLimitsText(DEFAULT_UPLOAD_LIMITS)}. ${CHAIN_FILES_NOTE} ` +
            keptSandboxText(" that reviews the same branch at the same commit"),
        );
      })
      .subsection("Pull Requests", (subsection) => {
        subsection.text(
          `With "openPullRequest": true, a review with confirmed findings has ${CODER_AGENT_NAME} open a ` +
            "pull request fixing them against the reviewed branch. Findings the reviewer didn't confirm " +
            "aren't sent for a fix.",
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          "A code-review.md with each confirmed finding's file, line, reason and fix, and the findings " +
            "the reviewer didn't confirm listed apart, with why. Then code-findings.json with every finding " +
            "as data, each marked confirmed or not, and static.json, the static analysers' results. With " +
            "openPullRequest, it then delivers a pull-request.md with the fix's pull request, or why none " +
            "was opened.",
        );
      });
  });

  return renderer.render();
};

export const whiteBoxReview = defineSkill({
  name: WHITE_BOX_SKILL_NAME,
  description: description(),
  input: whiteBoxInputSchema,
  runsAs: ["oneOff"],
  connections: [githubOAuth],
  price: {
    model: "cost_plus",
    currency: "usd",
    markupBps: 500,
  },
  delegates: ({ input }) => (input.openPullRequest ? [CODER_DELEGATE] : []),
  perform: async (task, { modelFor, agent }) => {
    const { repository, branch, instructions, openPullRequest, model } =
      task.input;

    const token = await task.credentials(githubOAuth);

    const { confirmed, reviewed } = await WhiteBoxServices.review(
      modelFor(model),
      task,
      token,
      {
        repository,
        branch,
        instructions,
        attachments: await UploadServices.chainFiles(task, agent),
      },
    );

    if (!openPullRequest) {
      return;
    }

    return FixServices.openReviewFixPullRequest(task, agent, {
      findings: confirmed,
      repository,
      baseBranch: reviewed.branch,
      model,
    });
  },
});
