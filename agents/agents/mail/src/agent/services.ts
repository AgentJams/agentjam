import { MarkdownPromptRenderer } from "@4arch/strompt";
import { TraceServices } from "@agentjam/lib-traces";
import type { AgentProfile, ConnectHandlers } from "@agentjam/sdk";
import type { LanguageModel } from "ai";
import { TraceCommands } from "../traces/commands.js";
import { AGENT_NAME, MANAGE_INBOX_SKILL } from "./constants.js";
import { autoDraftReplies } from "./skills/autoDraftReplies.js";
import { categorizeEmails } from "./skills/categorizeEmails.js";
import { dailyBriefing } from "./skills/dailyBriefing.js";
import { followUpReminders } from "./skills/followUpReminders.js";
import { manageInbox } from "./skills/manageInbox.js";
import type { AgentContext } from "./types.js";

class Services {
  public readonly skills = [
    manageInbox,
    autoDraftReplies,
    dailyBriefing,
    followUpReminders,
    categorizeEmails,
  ];

  public profile(): AgentProfile {
    const descriptionRenderer = new MarkdownPromptRenderer();

    descriptionRenderer.section("overview", (overviewSection) => {
      overviewSection.subsection("Introduction", (subsection) => {
        subsection.text(
          "AgentJam's Mail Agent, capable of searching, summarizing, labeling, archiving, trashing, " +
            "cleaning up, drafting and sending replies in your Gmail or Outlook inbox, and categorizing each new email as it arrives. " +
            "It also briefs you on the day's email, finds the emails you sent that nobody answered, finds the " +
            "mailing lists to leave, and extracts invoices and events into a spreadsheet and a calendar file. " +
            `It sends email only in ${MANAGE_INBOX_SKILL}, when the request turns sending on and asks it to. ` +
            "Every other skill saves email only as drafts.",
        );
      });
    });

    return {
      description: descriptionRenderer.render(),
      skills: this.skills,
    };
  }

  public connection(model: LanguageModel): ConnectHandlers<AgentContext> {
    return {
      skills: this.skills,
      context: { model },
      ...TraceServices.handlers(TraceCommands, AGENT_NAME),
    };
  }
}

export const AgentServices = new Services();
