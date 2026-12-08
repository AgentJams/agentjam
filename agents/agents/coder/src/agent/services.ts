import { keptSandboxText } from "@agentjam/lib-harness";
import { TraceServices } from "@agentjam/lib-traces";
import type { AgentProfile, ConnectHandlers } from "@agentjam/sdk";
import { SteeringServices } from "../steering/services.js";
import { TraceCommands } from "../traces/commands.js";
import { AGENT_NAME } from "./constants.js";
import { exploreRepository } from "./skills/exploreRepository.js";
import { implementChange } from "./skills/implementChange.js";
import { investigate } from "./skills/investigate.js";
import { maintainRepository } from "./skills/maintainRepository.js";
import { manageRepositorySecrets } from "./skills/manageRepositorySecrets.js";
import { monitorPullRequestReviews } from "./skills/monitorPullRequestReviews.js";
import { planChange } from "./skills/planChange.js";
import { reviewPullRequest } from "./skills/reviewPullRequest.js";

class Services {
  public readonly skills = [
    implementChange,
    maintainRepository,
    investigate,
    planChange,
    exploreRepository,
    reviewPullRequest,
    monitorPullRequestReviews,
    manageRepositorySecrets,
  ];

  public profile(): AgentProfile {
    return {
      description:
        "AgentJam's Coder Agent, which investigates, reviews and makes code changes to GitHub repositories in a cloud sandbox and opens pull requests with them. " +
        keptSandboxText(" on the same repository"),
      skills: this.skills,
    };
  }

  public connection(): ConnectHandlers {
    return {
      skills: this.skills,
      onMessage: (message) => SteeringServices.decline(message),
      ...TraceServices.handlers(TraceCommands, AGENT_NAME),
    };
  }
}

export const AgentServices = new Services();
