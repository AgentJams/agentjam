import { MarkdownPromptRenderer } from "@4arch/strompt";
import { CODER_AGENT_NAME } from "../../coder/constants.js";
import { sentryOAuth } from "../../connections/constants.js";
import { ERROR_REPORTED_TRIGGER_NAME } from "../../errors/constants.js";
import { ErrorServices } from "../../errors/services.js";
import { errorFixInputSchema } from "../../errors/types.js";
import { SentryServices } from "../../sentry/services.js";
import { FIX_SENTRY_ERRORS_SKILL_NAME, INCIDENT_PRICE } from "../constants.js";
import { defineSkill } from "../types.js";
import {
  errorFixResultDescription,
  evidenceDescription,
  followThroughDescription,
  pickErrorFixDelegates,
} from "../utils.js";

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(FIX_SENTRY_ERRORS_SKILL_NAME, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Each time a Sentry project sees a new unresolved issue, has " +
            `${CODER_AGENT_NAME} investigate it from the stack trace of its latest event against the GitHub ` +
            "repository the input names, and when it finds the root cause with at least medium confidence, " +
            "open a pull request that fixes it. Errors describing a problem the factory already handles in " +
            "the repository are counted on its incident instead of investigated again.",
        );
      })
      .subsection("Evidence", (subsection) => {
        subsection
          .text(
            evidenceDescription(
              "the issue's events, its project's releases and the logs the input chooses",
            ),
          )
          .text(followThroughDescription());
      })
      .subsection("Scheduling", (subsection) => {
        subsection.unorderedList(
          "Propose it as a trigger schedule, never as a one-off task",
          (rules) => {
            rules
              .bullet(
                `Set trigger {"name":"${ERROR_REPORTED_TRIGGER_NAME}","config":{"region"?:"us"|"de",` +
                  '"organization":"acme","project":"shop","pollIntervalMinutes"?}}, where region defaults ' +
                  "to us and the slugs are the ones in the project's Sentry URL",
              )
              .bullet(
                "The project is checked for new issues every pollIntervalMinutes, 1 by default, and issues " +
                  "first seen before the schedule started never fire",
              );
          },
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(errorFixResultDescription());
      });
  });

  return renderer.render();
};

export const fixSentryErrors = defineSkill({
  name: FIX_SENTRY_ERRORS_SKILL_NAME,
  description: description(),
  input: errorFixInputSchema,
  runsAs: ["trigger"],
  connections: [sentryOAuth],
  triggers: {
    [ERROR_REPORTED_TRIGGER_NAME]: SentryServices.newErrorTrigger(),
  },
  price: INCIDENT_PRICE,
  delegates: (proposal) => pickErrorFixDelegates(proposal),
  perform: (task, { modelFor, agent }) => {
    const { input } = task;

    return ErrorServices.fixSentryError(
      modelFor(input.model),
      task,
      agent,
      input,
    );
  },
});
