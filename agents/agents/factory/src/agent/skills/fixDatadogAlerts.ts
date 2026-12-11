import { MarkdownPromptRenderer } from "@4arch/strompt";
import { accept, reject } from "@agentjam/sdk";
import { ALERT_TRIGGERED_TRIGGER_NAME } from "../../alerts/constants.js";
import { AlertServices } from "../../alerts/services.js";
import { alertFixInputSchema } from "../../alerts/types.js";
import { CODER_AGENT_NAME } from "../../coder/constants.js";
import { datadogAlertsConnection } from "../../connections/constants.js";
import { FIX_DATADOG_ALERTS_SKILL_NAME, INCIDENT_PRICE } from "../constants.js";
import { defineSkill } from "../types.js";
import {
  alertDedupeDescription,
  alertLimitsDescription,
  errorFixResultDescription,
  evidenceDescription,
  followThroughDescription,
  pickErrorFixDelegates,
  reconcileDescription,
} from "../utils.js";

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(FIX_DATADOG_ALERTS_SKILL_NAME, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          `Each time a Datadog monitor starts alerting, reads the monitor's metric around the alert and has ` +
            `${CODER_AGENT_NAME} investigate it against the GitHub repository the input names, and when it ` +
            "finds the root cause with at least medium confidence, open a pull request that fixes it. " +
            alertDedupeDescription(),
        );
      })
      .subsection("Limits", (subsection) => {
        subsection.text(alertLimitsDescription());
      })
      .subsection("Evidence", (subsection) => {
        subsection
          .text(
            evidenceDescription(
              "the monitor's metric, the alerts and deploy events around it, and the logs the input chooses",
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
                `Set trigger {"name":"${ALERT_TRIGGERED_TRIGGER_NAME}","config":{"scope":"service:checkout AND ` +
                  "env:prod\"}}, where scope matches the monitors' tags",
              )
              .bullet(
                "The factory creates a Datadog webhook and a monitor notification rule that routes the " +
                  "scope's alerts to it, and removes both once the schedule ends",
              )
              .bullet(reconcileDescription("the account's monitor events"));
          },
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(errorFixResultDescription());
      });
  });

  return renderer.render();
};

export const fixDatadogAlerts = defineSkill({
  name: FIX_DATADOG_ALERTS_SKILL_NAME,
  description: description(),
  input: alertFixInputSchema,
  runsAs: ["trigger"],
  connections: [datadogAlertsConnection],
  triggers: {
    [ALERT_TRIGGERED_TRIGGER_NAME]: AlertServices.datadogAlertTrigger(),
  },
  price: INCIDENT_PRICE,
  delegates: (proposal) => pickErrorFixDelegates(proposal),
  consider: () =>
    AlertServices.receivesWebhooks("datadog")
      ? accept()
      : reject(
          `"${FIX_DATADOG_ALERTS_SKILL_NAME}" is unavailable, since this factory doesn't receive Datadog webhooks`,
        ),
  perform: (task, { modelFor, agent }) => {
    const { input } = task;

    return AlertServices.fixDatadogAlert(
      modelFor(input.model),
      task,
      agent,
      input,
    );
  },
});
