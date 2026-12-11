import { MarkdownPromptRenderer } from "@4arch/strompt";
import {
  CODER_AGENT_NAME,
  EXPLORE_REPOSITORY_DELEGATE,
  PULL_REQUEST_DELEGATES,
} from "../../coder/constants.js";
import { LogServices } from "../../logs/services.js";
import { ObservabilityServices } from "../../observability/services.js";
import { observabilityInputSchema } from "../../observability/types.js";
import {
  IMPROVE_OBSERVABILITY_PRICE,
  IMPROVE_OBSERVABILITY_SKILL_NAME,
} from "../constants.js";
import { defineSkill } from "../types.js";
import {
  followThroughDescription,
  incidentReferenceDescription,
} from "../utils.js";

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(IMPROVE_OBSERVABILITY_SKILL_NAME, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "For an incident whose production evidence was too thin to decide, meaning its investigation " +
            `supported no hypothesis, has ${CODER_AGENT_NAME} first explore the repository for where the ` +
            "failure runs and what is logged, measured and alerted on there, and then open a pull request " +
            "adding only the logging, metric or alert that was missing, so the next occurrence can be " +
            "diagnosed. The pull request changes no behaviour and doesn't fix the incident. An incident " +
            "gets one such pull request, and none when its evidence supported a root cause. When the " +
            "incident was never investigated, the factory first investigates the logs the input chooses.",
        );
      })
      .subsection("Incident", (subsection) => {
        subsection
          .text(incidentReferenceDescription())
          .text(followThroughDescription());
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          "observability.md with what the evidence couldn't decide and where to observe it, then " +
            "pull-request.md with the pull request, or why none was opened.",
        );
      });
  });

  return renderer.render();
};

export const improveObservability = defineSkill({
  name: IMPROVE_OBSERVABILITY_SKILL_NAME,
  description: description(),
  input: observabilityInputSchema,
  runsAs: ["oneOff"],
  price: IMPROVE_OBSERVABILITY_PRICE,
  delegates: ({ input }) => [
    EXPLORE_REPOSITORY_DELEGATE,
    ...PULL_REQUEST_DELEGATES,
    ...LogServices.searchDelegates(input.logs),
  ],
  perform: (task, { modelFor, agent }) => {
    const { input } = task;

    return ObservabilityServices.improve(
      modelFor(input.model),
      task,
      agent,
      input,
    );
  },
});
