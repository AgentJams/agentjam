import { MarkdownPromptRenderer } from "@4arch/strompt";
import { LARGE_UPLOAD_LIMITS, uploadLimitsText } from "@agentjam/lib-harness";
import type { Delegate } from "@agentjam/sdk";
import { INVESTIGATION_LIMITS } from "../alerts/constants.js";
import {
  CODER_AGENT_NAME,
  INVESTIGATE_DELEGATE,
  PULL_REQUEST_DELEGATES,
  REVIEW_SUBSCRIPTION_DAYS,
} from "../coder/constants.js";
import type { ErrorFixInput } from "../errors/types.js";
import { LogServices } from "../logs/services.js";

export const pickErrorFixDelegates = ({
  input: { openPullRequest, logs },
}: {
  input: Pick<ErrorFixInput, "openPullRequest" | "logs">;
}): Delegate[] => [
  INVESTIGATE_DELEGATE,
  ...(openPullRequest ? PULL_REQUEST_DELEGATES : []),
  ...LogServices.searchDelegates(logs),
];

export const errorFixResultDescription = () =>
  "Each run delivers investigation.md with the root cause, or the incident that already covers the error, " +
  "then pull-request.md with the fix's pull request, or why none was opened.";

export const alertDedupeDescription = () =>
  "Alerts describing a problem the factory already handles in the repository, or firing again after their " +
  "investigation found no bug, are counted on its incident instead of investigated again. Alerts that resolve, " +
  "alerts below the input's minSeverity, alerts whose query watches for telemetry that stopped arriving, and " +
  "alerts whose rule's query returns no data since they started firing are never investigated. Each " +
  "investigation is also told the other alerts firing in the schedule's scope.";

export const alertLimitsDescription = () => {
  const limits = INVESTIGATION_LIMITS.map(
    ({ maxInvestigations, window }) => `${maxInvestigations} per ${window}`,
  );

  return (
    `Alerts start at most ${limits.join(", ")} investigations in a repository, across its alert schedules, ` +
    "and each alert held back past them costs only its duplicate check and is recorded as a failed incident."
  );
};

export const reconcileDescription = (history: string) =>
  `The factory also checks ${history} every 5 minutes for alerts whose webhook never arrived, and alerts ` +
  "raised before the schedule started never fire.";

export const evidenceDescription = (sources: string) =>
  `First the factory pulls ${sources} into an offline sandbox, tests its hypotheses against them with ` +
  `queries, and attaches what it pulled and found to ${CODER_AGENT_NAME}'s tasks as evidence.zip.`;

export const sandboxFilesDescription = () =>
  `They're copied into the sandbox, ${uploadLimitsText(LARGE_UPLOAD_LIMITS)}, the newest file of each name.`;

export const incidentReferenceDescription = () =>
  'Name the incident with the "incident" input: the incident id in one of the factory\'s reports, or the ' +
  "link of its issue or pull request. Without it, the repository's latest incident is used. Only your " +
  "own incidents can be named.";

export const followThroughDescription = () =>
  `${CODER_AGENT_NAME} waits for the pull request's CI, and addresses its review feedback for ` +
  `${REVIEW_SUBSCRIPTION_DAYS} days.`;

/**
 * Builds the description the three Watch Deploys skills share, which differ in where they read a service's
 * deploys and its error counts from.
 *
 * @param name The skill's name.
 * @param deploys Where the skill reads deploys from, completing "Deploys from".
 * @param errors Where the skill reads error counts from, completing "Error counts from".
 * @return The description.
 */
export const watchDeploysDescription = (
  name: string,
  deploys: string,
  errors: string,
) => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(name, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Watches a service's deploys and, without being asked, investigates the ones that raised its " +
            "error rate. Run it on a cron schedule, such as every 15 minutes, or as a task. Each run " +
            "judges the deploys since the run before it, oldest first, once windowMinutes have passed " +
            "since the deploy: it counts the errors in the window before the deploy and in the window " +
            "after it, and calls the deploy a regression when at least minErrors followed it and they " +
            "are at least regressionFactor times those before it.",
        );
      })
      .subsection("Sources", (subsection) => {
        subsection.unorderedList("This skill reads", (sources) => {
          sources
            .bullet(`Deploys from ${deploys}`)
            .bullet(`Error counts from ${errors}`);
        });
      })
      .subsection("Regressions", (subsection) => {
        subsection.text(
          "A regression is filed as an incident and investigated like a production error: the evidence " +
            `in a sandbox, then ${CODER_AGENT_NAME} in the repository, comparing the release with the one ` +
            "before it. When it finds the change that raised the errors with enough confidence, it opens " +
            "a pull request reverting that change, for you to merge if you want the release undone. " +
            "Nothing is merged or rolled back for you. A run judges at most 10 deploys and investigates " +
            "at most one regression, and the next run carries on from there. " +
            followThroughDescription(),
        );
      })
      .subsection("Limits", (subsection) => {
        subsection.text(
          "The first run looks back one day. When the source records no deploys at all, the result says " +
            "the factory has no deploy source rather than guessing at one. A deploy whose errors can't be " +
            "counted is listed as unjudged, and tried again by the next runs for 6 hours.",
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          "deploys.md with each deploy judged and its error counts, and for a regression " +
            "investigation.md and pull-request.md.",
        );
      });
  });

  return renderer.render();
};
