import { MarkdownPromptRenderer } from "@4arch/strompt";
import { modelGate, type ModelFactory } from "@agentjam/lib-models";
import { TraceServices } from "@agentjam/lib-traces";
import type { AgentProfile, ConnectHandlers } from "@agentjam/sdk";
import { MAIL_AGENT_NAME } from "../outreach/constants.js";
import { RESEARCH_AGENT_NAME } from "../research/constants.js";
import { TraceCommands } from "../traces/commands.js";
import { AGENT_NAME } from "./constants.js";
import { accountBrief } from "./skills/accountBrief.js";
import { draftOutreach } from "./skills/draftOutreach.js";
import { enrichPerson } from "./skills/enrichPerson.js";
import { exportProspects } from "./skills/export.js";
import { prospect } from "./skills/prospect.js";
import { refreshList } from "./skills/refreshList.js";
import { verifyEmail } from "./skills/verifyEmail.js";
import type { AgentContext } from "./types.js";

class Services {
  public readonly skills = [
    enrichPerson,
    prospect,
    verifyEmail,
    draftOutreach,
    accountBrief,
    exportProspects,
    refreshList,
  ];

  public connection(modelFor: ModelFactory): ConnectHandlers<AgentContext> {
    return {
      skills: this.skills,
      context: { modelFor },
      onProposal: modelGate,
      ...TraceServices.handlers(TraceCommands, AGENT_NAME),
    };
  }

  public profile(): AgentProfile {
    const descriptionRenderer = new MarkdownPromptRenderer();

    descriptionRenderer.section("overview", (overviewSection) => {
      overviewSection
        .subsection("Introduction", (subsection) => {
          subsection.text(
            "AgentJam's Sales Agent finds people and their LinkedIn profiles with Exa people " +
              "search, and enriches them with verified email addresses through a waterfall of " +
              "enrichment providers that ends with guessing addresses and verifying each guess. " +
              "It scores the people it finds against an ideal customer profile, finds lookalikes of an " +
              `attached customer list, briefs a seller on a company through ${RESEARCH_AGENT_NAME}, exports ` +
              `a list for a CRM, and re-runs a saved search on a schedule. It has ${MAIL_AGENT_NAME} write ` +
              "outreach in the user's own mailbox, saved as drafts unless the request turns sending on.",
          );
        })
        .subsection("Requests", (subsection) => {
          subsection.text(
            "Every skill returns a JSON artifact. Tasks' text isn't read, so any text works.",
          );
        });
    });

    return {
      description: descriptionRenderer.render(),
      skills: this.skills,
    };
  }
}

export const AgentServices = new Services();
