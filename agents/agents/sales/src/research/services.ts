import { priceRatio } from "@agentjam/lib-costs";
import type { Agent } from "@agentjam/sdk";
import {
  RESEARCH_AGENT_NAME,
  RESEARCH_MAX_PRICE_CENTS,
  RESEARCH_MAX_PRICE_PRICED_AT,
  RESEARCH_SKILL,
} from "./constants.js";
import type { ResearchOptions } from "./types.js";

class Services {
  public async research(
    agent: Agent,
    request: string,
    { model, signal, attachments = [] }: ResearchOptions,
  ): Promise<string> {
    const task = await agent.propose(RESEARCH_AGENT_NAME, request, {
      skill: RESEARCH_SKILL,
      input: { model },
      attachments,
      maxPriceCents: Math.round(
        RESEARCH_MAX_PRICE_CENTS *
          priceRatio(model, RESEARCH_MAX_PRICE_PRICED_AT),
      ),
      signal,
    });

    // INVARIANT: the relay adds what the research was charged to the cost of the task that needs it, so the
    // caller never bills it itself.
    const artifacts = await task.result();

    return artifacts
      .map((artifact) =>
        artifact.type === "text" ? artifact.text : `[file ${artifact.name}]`,
      )
      .join("\n\n");
  }
}

export const ResearchServices = new Services();
