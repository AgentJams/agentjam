import { MarkdownPromptRenderer } from "@4arch/strompt";
import { githubOAuth } from "../../connections/constants.js";
import { LogServices } from "../../logs/services.js";
import { VerificationServices } from "../../verification/services.js";
import { verifyFixInputSchema } from "../../verification/types.js";
import { VERIFY_FIX_PRICE, VERIFY_FIX_SKILL_NAME } from "../constants.js";
import { defineSkill } from "../types.js";

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(VERIFY_FIX_SKILL_NAME, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Checks whether the factory's fixes in a GitHub repository held. Run it as a task, or on a cron " +
            "schedule such as hourly. For each incident with a fix it reads the pull request's state, and " +
            "once the fix is merged and has had settleMinutes to reach production, looks for the error " +
            "again: a new report of the incident from one of your factory schedules, and, in the logs " +
            "the input chooses, logs whose stack trace has the incident's fingerprint, counted exactly.",
        );
      })
      .subsection("Outcomes", (subsection) => {
        subsection.unorderedList("Each fix ends as one of", (outcomes) => {
          outcomes
            .bullet(
              "Recurred: the error came back. The incident is reopened, so its next report is " +
                "investigated anew, and its GitHub issue, when it has one, is reopened with what was found",
            )
            .bullet(
              "Verified: no sign of the error for watchDays after the merge",
            )
            .bullet(
              "Unfixed again: the pull request was closed without merging",
            )
            .bullet(
              "Still watched: not merged yet, or merged and quiet so far",
            );
        });
      })
      .subsection("Limits", (subsection) => {
        subsection.text(
          "Sentry, PagerDuty, Datadog and Grafana are not queried by this skill: their errors count once " +
            "your Fix schedule for them reports the error again. Without logs and without such a schedule, " +
            "a quiet fix only shows that nothing was reported to the factory.",
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          "verification.md, the fixes that didn't hold first, each with what was found.",
        );
      });
  });

  return renderer.render();
};

export const verifyFix = defineSkill({
  name: VERIFY_FIX_SKILL_NAME,
  description: description(),
  input: verifyFixInputSchema,
  connections: [githubOAuth],
  price: VERIFY_FIX_PRICE,
  delegates: ({ input }) => LogServices.searchDelegates(input.logs),
  perform: (task, { agent }) =>
    VerificationServices.verifyFixes(task, agent, task.input),
});
