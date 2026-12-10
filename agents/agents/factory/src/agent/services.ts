import { MarkdownPromptRenderer } from "@4arch/strompt";
import { modelGate, type ModelFactory } from "@agentjam/lib-models";
import { TraceServices } from "@agentjam/lib-traces";
import type { AgentProfile, ConnectHandlers } from "@agentjam/sdk";
import { CODER_AGENT_NAME } from "../coder/constants.js";
import { TraceCommands } from "../traces/commands.js";
import { KEPT_CONVERSATIONS } from "../traces/constants.js";
import { AGENT_NAME } from "./constants.js";
import { buildFeature } from "./skills/buildFeature.js";
import { fixDatadogAlerts } from "./skills/fixDatadogAlerts.js";
import { fixGrafanaAlerts } from "./skills/fixGrafanaAlerts.js";
import { fixPagerDutyIncidents } from "./skills/fixPagerDutyIncidents.js";
import { fixSentryErrors } from "./skills/fixSentryErrors.js";
import { improveObservability } from "./skills/improveObservability.js";
import { investigateBugReport } from "./skills/investigateBugReport.js";
import { reliabilityDigest } from "./skills/reliabilityDigest.js";
import {
  searchDatadogLogs,
  searchPostHogLogs,
  searchSplunkLogs,
} from "./skills/searchLogs.js";
import { triageBacklog } from "./skills/triageBacklog.js";
import { verifyFix } from "./skills/verifyFix.js";
import { watchDatadogDeploys } from "./skills/watchDatadogDeploys.js";
import { watchDeploys } from "./skills/watchDeploys.js";
import { watchSentryDeploys } from "./skills/watchSentryDeploys.js";
import { workAssignedIssues } from "./skills/workAssignedIssues.js";
import { workAssignedJiraIssues } from "./skills/workAssignedJiraIssues.js";
import { writePostmortem } from "./skills/writePostmortem.js";
import type { AgentContext } from "./types.js";

class Services {
  public readonly skills = [
    investigateBugReport,
    workAssignedIssues,
    workAssignedJiraIssues,
    fixSentryErrors,
    fixPagerDutyIncidents,
    fixDatadogAlerts,
    fixGrafanaAlerts,
    buildFeature,
    writePostmortem,
    verifyFix,
    improveObservability,
    triageBacklog,
    watchDeploys,
    watchSentryDeploys,
    watchDatadogDeploys,
    reliabilityDigest,
    searchSplunkLogs,
    searchPostHogLogs,
    searchDatadogLogs,
  ];

  public profile(): AgentProfile {
    const descriptionRenderer = new MarkdownPromptRenderer();

    descriptionRenderer.section("overview", (overviewSection) => {
      overviewSection.subsection("Introduction", (subsection) => {
        subsection.text(
          "AgentJam's Software Factory Agent, which investigates bug reports against GitHub repositories, " +
            "works the GitHub and Jira issues assigned to it, and fixes the errors Sentry and PagerDuty report and " +
            "the alerts Datadog and Grafana raise, reading their telemetry and your Splunk, PostHog or " +
            `Datadog logs, deduplicating them and having ${CODER_AGENT_NAME} open pull requests that resolve them, ` +
            "and builds features as stacks of pull requests. It follows its incidents through: it checks that a " +
            "merged fix held and reopens the incident when the error returns, writes postmortems from the " +
            "evidence, adds the logging, metrics or alerts an undecided incident lacked, triages a repository's " +
            "open issues, watches GitHub, Sentry and Datadog deploys for error-rate regressions and proposes " +
            "reverts, and sends a reliability digest of what changed.",
        );
      });
    });

    return {
      description: descriptionRenderer.render(),
      skills: this.skills,
    };
  }

  public connection(modelFor: ModelFactory): ConnectHandlers<AgentContext> {
    return {
      skills: this.skills,
      context: { modelFor },
      onProposal: modelGate,
      ...TraceServices.handlers(TraceCommands, AGENT_NAME, {
        conversations: KEPT_CONVERSATIONS,
      }),
    };
  }
}

export const AgentServices = new Services();
