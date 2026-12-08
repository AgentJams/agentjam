import { MarkdownPromptRenderer } from "@4arch/strompt";
import { keptSandboxText } from "@agentjam/lib-harness";
import { modelChoiceSchema } from "@agentjam/lib-models";
import { accept, isIntervalAtLeast, reject } from "@agentjam/sdk";
import { DigestCommands } from "../../digests/commands.js";
import { MIN_DIGEST_INTERVAL_MINUTES } from "../../digests/constants.js";
import { PROJECT_PACK_NAME } from "../../research/constants.js";
import { ResearchServices } from "../../research/services.js";
import {
  DEEP_RESEARCH_MIN_AUTHORIZED_CENTS,
  DIGEST_SKILL_NAME,
  MARKUP_BPS,
} from "../constants.js";
import { defineSkill } from "../types.js";

const digestInputSchema = modelChoiceSchema().prefault({});

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(DIGEST_SKILL_NAME, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Keeps watch on a topic and briefs the requester on what is new. The task's text says what to keep up " +
            "with, such as a company, a market, a regulation or a field of research. Schedule it with a cron, " +
            `such as "0 8 * * 1" for every Monday morning, at most every ${MIN_DIGEST_INTERVAL_MINUTES} minutes. ` +
            "Every task and schedule must pass an input, even {} for the default model.",
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          "The first run returns a short brief in Markdown on where things stand. Every later run of the " +
            "schedule goes on from the last run's sources and returns only what changed since its brief, newest " +
            "first, each item dated and a footnote quoting a source read in that run, and says so plainly when " +
            "nothing changed. Each brief is checked and reviewed like a Deep Research report, the review also " +
            `holding it against the previous brief, and ${PROJECT_PACK_NAME} comes with it.`,
        );
      })
      .subsection("One-off Tasks", (subsection) => {
        subsection.text(
          `A one-off task returns the first brief. A follow-up to it returns what changed since. ${keptSandboxText()}`,
        );
      });
  });

  return renderer.render();
};

export const researchDigest = defineSkill({
  name: DIGEST_SKILL_NAME,
  description: description(),
  input: digestInputSchema,
  price: {
    model: "cost_plus",
    currency: "usd",
    markupBps: MARKUP_BPS,
    minAuthorizedCents: DEEP_RESEARCH_MIN_AUTHORIZED_CENTS,
  },
  consider: ({ cron }) => {
    if (
      cron !== undefined &&
      !isIntervalAtLeast(cron, MIN_DIGEST_INTERVAL_MINUTES * 60_000)
    ) {
      return reject(
        `"${DIGEST_SKILL_NAME}" runs at most every ${MIN_DIGEST_INTERVAL_MINUTES} minutes, but "${cron.expression}" ` +
          'runs more often. Use a cron such as "0 8 * * 1" for every Monday morning.',
      );
    }

    return accept();
  },
  perform: async (task, context) =>
    ResearchServices.research(context, task, "digest", {
      ...task.input,
      last: await DigestCommands.last(task),
    }),
});
