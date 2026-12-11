import { MarkdownPromptRenderer } from "@4arch/strompt";
import { accept, reject } from "@agentjam/sdk";
import { CODER_AGENT_NAME } from "../../coder/constants.js";
import { pagerDutyOAuth } from "../../connections/constants.js";
import { ERROR_REPORTED_TRIGGER_NAME } from "../../errors/constants.js";
import { ErrorServices } from "../../errors/services.js";
import { errorFixInputSchema } from "../../errors/types.js";
import { PagerDutyServices } from "../../pagerduty/services.js";
import {
  FIX_PAGERDUTY_INCIDENTS_SKILL_NAME,
  INCIDENT_PRICE,
} from "../constants.js";
import { defineSkill } from "../types.js";
import {
  errorFixResultDescription,
  evidenceDescription,
  followThroughDescription,
  pickErrorFixDelegates,
} from "../utils.js";

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(FIX_PAGERDUTY_INCIDENTS_SKILL_NAME, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Each time a PagerDuty service triggers an incident, has " +
            `${CODER_AGENT_NAME} investigate it from its alerts' details, such as the stack trace a ` +
            "monitoring tool attached, against the GitHub repository the input names, and when it finds the " +
            "root cause with at least medium confidence, open a pull request that fixes it. Incidents " +
            "describing a problem the factory already handles in the repository are counted on its incident " +
            "instead of investigated again.",
        );
      })
      .subsection("Evidence", (subsection) => {
        subsection
          .text(evidenceDescription("the logs the input chooses"))
          .text(followThroughDescription());
      })
      .subsection("Scheduling", (subsection) => {
        subsection.unorderedList(
          "Propose it as a trigger schedule, never as a one-off task",
          (rules) => {
            rules
              .bullet(
                `Set trigger {"name":"${ERROR_REPORTED_TRIGGER_NAME}","config":{"serviceId":"PABC123"}}, ` +
                  "with the id in the service's PagerDuty URL",
              )
              .bullet(
                "The factory subscribes a PagerDuty webhook to the service's triggered incidents while the " +
                  "schedule runs, and deletes it once the schedule ends. Incidents triggered before the " +
                  "schedule started never fire.",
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

export const fixPagerDutyIncidents = defineSkill({
  name: FIX_PAGERDUTY_INCIDENTS_SKILL_NAME,
  description: description(),
  input: errorFixInputSchema,
  runsAs: ["trigger"],
  connections: [pagerDutyOAuth],
  triggers: {
    [ERROR_REPORTED_TRIGGER_NAME]: PagerDutyServices.incidentTrigger(),
  },
  price: INCIDENT_PRICE,
  delegates: (proposal) => pickErrorFixDelegates(proposal),
  consider: () =>
    PagerDutyServices.receivesWebhooks()
      ? accept()
      : reject(
          `"${FIX_PAGERDUTY_INCIDENTS_SKILL_NAME}" is unavailable, since this factory doesn't receive PagerDuty webhooks`,
        ),
  perform: (task, { modelFor, agent }) => {
    const { input } = task;

    return ErrorServices.fixPagerDutyIncident(
      modelFor(input.model),
      task,
      agent,
      input,
    );
  },
});
