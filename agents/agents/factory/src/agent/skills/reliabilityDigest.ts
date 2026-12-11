import { MarkdownPromptRenderer } from "@4arch/strompt";
import { DigestServices } from "../../digests/services.js";
import { digestInputSchema } from "../../digests/types.js";
import {
  RELIABILITY_DIGEST_PRICE,
  RELIABILITY_DIGEST_SKILL_NAME,
} from "../constants.js";
import { defineSkill } from "../types.js";

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(RELIABILITY_DIGEST_SKILL_NAME, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Writes a reliability digest of a GitHub repository from the incidents your factory schedules " +
            "and tasks filed for it. Run it on a cron schedule, such as weekly, or as a task. Each digest " +
            "covers the time since the one before it and reports only what changed since then, or says " +
            "that nothing did. It reads the factory's own records, calls no model and starts no coder task.",
        );
      })
      .subsection("Contents", (subsection) => {
        subsection.unorderedList("A digest reports", (contents) => {
          contents
            .bullet(
              "Recurring incidents: problems filed more than once in the last 90 days, or whose fix " +
                "didn't hold, grouped by the fingerprint of their stack trace, or by source and title " +
                "when they have none",
            )
            .bullet(
              "Noisy alerts: alerts that fired three times or more without any of them leading to a fix",
            )
            .bullet(
              "Trends: incidents opened, fixes merged, fixes verified and errors back after a fix, in " +
                "this period against the period of the same length before it",
            )
            .bullet(
              "A chart of those trends per day, drawn by obs chart in the factory's sandbox, when the " +
                "sandbox is configured and there is something to draw",
            );
        });
      })
      .subsection("Limits", (subsection) => {
        subsection.text(
          "Merges, verified fixes and recurrences are known only where a Verify Fix task or schedule " +
            "recorded them, so schedule that too. The first digest covers the input's days and lists " +
            "everything it finds.",
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text("digest.md, and incidents.png when a chart was drawn.");
      });
  });

  return renderer.render();
};

export const reliabilityDigest = defineSkill({
  name: RELIABILITY_DIGEST_SKILL_NAME,
  description: description(),
  input: digestInputSchema,
  price: RELIABILITY_DIGEST_PRICE,
  perform: (task) => DigestServices.write(task, task.input),
});
