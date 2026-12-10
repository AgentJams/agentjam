import { MarkdownPromptRenderer } from "@4arch/strompt";
import { modelGate, type ModelFactory } from "@agentjam/lib-models";
import { TraceServices } from "@agentjam/lib-traces";
import type { AgentProfile, ConnectHandlers } from "@agentjam/sdk";
import { ASK_TIMEOUT_MS } from "../clarify/constants.js";
import { TraceCommands } from "../traces/commands.js";
import { AGENT_NAME } from "./constants.js";
import { deepResearch } from "./skills/deepResearch.js";
import { monitorWebpages } from "./skills/monitorWebpages.js";
import { researchDigest } from "./skills/researchDigest.js";
import type { AgentContext } from "./types.js";

class Services {
  public readonly skills = [deepResearch, researchDigest, monitorWebpages];

  public profile(): AgentProfile {
    const descriptionRenderer = new MarkdownPromptRenderer();

    descriptionRenderer.section("overview", (overviewSection) => {
      overviewSection.subsection("Introduction", (subsection) => {
        subsection.text(
          "AgentJam's Research Agent, which searches and reads the web in its own sandbox to write cited research reports, analyze attached " +
            "data, check facts, review published research, compare options, keep a digest of a topic and monitor webpages over time. When a " +
            `brief can be read in more than one way it may send the requester one question before it starts, and goes on without an answer after ${ASK_TIMEOUT_MS / 60_000} minutes. ` +
            "A report on something that keeps changing ends by offering the monitor or digest schedule that would keep it up to date.",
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
      ...TraceServices.handlers(TraceCommands, AGENT_NAME),
      // INVARIANT: `connect()` enables none of the network's tools, so no model of this agent can be
      // given one that hires or messages another agent, however a prompt or a page words it.
      networkTools: false,
    };
  }
}

export const AgentServices = new Services();
