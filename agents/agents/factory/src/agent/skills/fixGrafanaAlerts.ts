import { MarkdownPromptRenderer } from "@4arch/strompt";
import { accept, reject } from "@agentjam/sdk";
import { ALERT_TRIGGERED_TRIGGER_NAME } from "../../alerts/constants.js";
import { AlertServices } from "../../alerts/services.js";
import { grafanaAlertFixInputSchema } from "../../alerts/types.js";
import { CODER_AGENT_NAME } from "../../coder/constants.js";
import { grafanaAlertsConnection } from "../../connections/constants.js";
import { FIX_GRAFANA_ALERTS_SKILL_NAME, INCIDENT_PRICE } from "../constants.js";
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

  renderer.section(FIX_GRAFANA_ALERTS_SKILL_NAME, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Each time a Grafana alert rule starts firing, reads the rule's Prometheus query around the alert " +
            `and has ${CODER_AGENT_NAME} investigate it against the GitHub repository the input names, and ` +
            "when it finds the root cause with at least medium confidence, open a pull request that fixes " +
            `it. ${alertDedupeDescription()} Neither are Grafana's DatasourceNoData and DatasourceError ` +
            "alerts, nor Grafana Cloud's Knowledge Graph insights.",
        );
      })
      .subsection("Limits", (subsection) => {
        subsection.text(alertLimitsDescription());
      })
      .subsection("Evidence", (subsection) => {
        subsection
          .text(
            evidenceDescription(
              "the rule's Prometheus query, the alerts around it and the logs the input chooses",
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
                `Set trigger {"name":"${ALERT_TRIGGERED_TRIGGER_NAME}","config":{"scope":"service=\\"checkout\\""}}, ` +
                  "where scope is Alertmanager label matchers naming the repository's own alerts",
              )
              .bullet(
                "The factory creates a Grafana contact point and a notification policy route for the scope, " +
                  "and removes both once the schedule ends",
              )
              .bullet(reconcileDescription("the instance's alerts"));
          },
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(errorFixResultDescription());
      });
  });

  return renderer.render();
};

export const fixGrafanaAlerts = defineSkill({
  name: FIX_GRAFANA_ALERTS_SKILL_NAME,
  description: description(),
  input: grafanaAlertFixInputSchema,
  runsAs: ["trigger"],
  connections: [grafanaAlertsConnection],
  triggers: {
    [ALERT_TRIGGERED_TRIGGER_NAME]: AlertServices.grafanaAlertTrigger(),
  },
  price: INCIDENT_PRICE,
  delegates: (proposal) => pickErrorFixDelegates(proposal),
  consider: () =>
    AlertServices.receivesWebhooks("grafana")
      ? accept()
      : reject(
          `"${FIX_GRAFANA_ALERTS_SKILL_NAME}" is unavailable, since this factory doesn't receive Grafana webhooks`,
        ),
  perform: (task, { modelFor, agent }) => {
    const { input } = task;

    return AlertServices.fixGrafanaAlert(
      modelFor(input.model),
      task,
      agent,
      input,
    );
  },
});
