import { MarkdownPromptRenderer } from "@4arch/strompt";
import {
  CODER_AGENT_NAME,
  PLAN_CHANGE_DELEGATE,
  PULL_REQUEST_DELEGATES,
  REVIEW_PULL_REQUEST_DELEGATE,
} from "../../coder/constants.js";
import { FeatureServices } from "../../features/services.js";
import { buildFeatureInputSchema } from "../../features/types.js";
import { BUILD_FEATURE_PRICE, BUILD_FEATURE_SKILL_NAME } from "../constants.js";
import { defineSkill } from "../types.js";
import { followThroughDescription } from "../utils.js";

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(BUILD_FEATURE_SKILL_NAME, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Builds a feature in a GitHub repository as a stack of pull requests, planned and judged in the " +
            `repository itself: ${CODER_AGENT_NAME} plans the stack from the code, with the acceptance rows ` +
            "each pull request must meet, opens each pull request on top of the one before, and plans the " +
            "remaining steps again after each. Last it reviews the top of the stack against every row, and " +
            "repairs the rows it finds unmet once. The task's text and text attachments, such as a spec, " +
            `describe the feature. Progress is saved after every pull request. ${followThroughDescription()}`,
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          "plan.md with the feature's summary, each pull request's scope and acceptance rows, and the " +
            "questions the request leaves open, delivered before the first pull request opens, then " +
            "pull-requests.md listing each pull request in merge order and whether each acceptance row " +
            "was met, or where the stack stopped and why.",
        );
      });
  });

  return renderer.render();
};

export const buildFeature = defineSkill({
  name: BUILD_FEATURE_SKILL_NAME,
  description: description(),
  input: buildFeatureInputSchema,
  runsAs: ["oneOff"],
  price: BUILD_FEATURE_PRICE,
  resumable: true,
  delegates: [
    PLAN_CHANGE_DELEGATE,
    ...PULL_REQUEST_DELEGATES,
    REVIEW_PULL_REQUEST_DELEGATE,
  ],
  perform: (task, { agent }) =>
    FeatureServices.buildFeature(task, agent, task.input),
});
