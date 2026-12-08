import { MarkdownPromptRenderer } from "@4arch/strompt";
import { accept, reject, type Proposal } from "@agentjam/sdk";
import { z } from "zod";
import { loginSchema, type Login } from "../../blackbox/types.js";
import { BUNDLE_FILE_NAME } from "../../retests/constants.js";
import { RetestServices } from "../../retests/services.js";
import { accountsOf } from "../../sandbox/utils.js";
import { readTestScope } from "../../scope/utils.js";
import { BLACK_BOX_SKILL_NAME, RETEST_SKILL_NAME } from "../constants.js";
import { defineSkill } from "../types.js";

const retestInputSchema = z.object({
  login: loginSchema
    .optional()
    .describe(
      "The test account the original test signed in with, required when it used one, since a test " +
        "account is never kept after a test",
    ),
  secondLogin: loginSchema
    .optional()
    .describe(
      "The second test account of the original test, required when it compared two accounts",
    ),
});

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(RETEST_SKILL_NAME, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          `Retests a finished "${BLACK_BOX_SKILL_NAME}" or merged pull request test after its findings ` +
            "were fixed: runs the script that demonstrated each finding again, unchanged, against the " +
            "same website, and reports which findings still reproduce. It does no new testing, and no " +
            "model takes part in it.",
        );
      })
      .subsection("Original Test", (subsection) => {
        subsection.unorderedList(
          "Say which test to retest in one of these ways",
          (ways) => {
            ways
              .bullet("Propose the retest as a follow-up of the original test")
              .bullet(
                `Attach the ${BUNDLE_FILE_NAME} the original test delivered, unchanged`,
              );
          },
        );
      })
      .subsection("Authorization", (subsection) => {
        subsection.text(
          "Only whoever the original test was run for can have it retested, and only against the " +
            "website that test was authorized for, from a sandbox held to that website the same way. " +
            `A ${BUNDLE_FILE_NAME} this agent didn't deliver, or one changed since, is rejected.`,
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          "A retest-report.md listing the findings that still reproduce and the ones that no longer " +
            "do, with each script's output, then retest.json with the same as data, and traffic.jsonl, " +
            "the record of every request the retest made.",
        );
      });
  });

  return renderer.render();
};

export const retest = defineSkill({
  name: RETEST_SKILL_NAME,
  description: description(),
  input: retestInputSchema,
  runsAs: ["oneOff"],
  attachments: {
    mustInclude: {
      bundle: {
        description: `The ${BUNDLE_FILE_NAME} the original test delivered, attached or carried over from the test this follows up on`,
        anyOf: [{ extension: ".json" }],
        orPreviousArtifact: true,
      },
    },
  },
  price: {
    model: "cost_plus",
    currency: "usd",
    markupBps: 500,
  },
  consider: (proposal) => {
    const { login, secondLogin } = proposal.input;

    return considerRetest(proposal, accountsOf(login, secondLogin));
  },
  perform: async (task) => {
    const { login, secondLogin } = task.input;

    await RetestServices.retest(task, accountsOf(login, secondLogin));
  },
});

const considerRetest = async (proposal: Proposal, logins: Login[]) => {
  const { test } = await RetestServices.authorize(proposal);

  RetestServices.requireAccounts(test, logins);

  const { refusal } = readTestScope(
    test.origin,
    logins[0]?.loginUrl,
    logins[1]?.loginUrl,
  );

  return refusal === undefined ? accept() : reject(refusal);
};
