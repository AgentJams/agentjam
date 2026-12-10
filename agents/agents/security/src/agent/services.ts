import { MarkdownPromptRenderer } from "@4arch/strompt";
import { modelGate, type ModelFactory } from "@agentjam/lib-models";
import { TraceServices } from "@agentjam/lib-traces";
import type { AgentProfile, ConnectHandlers } from "@agentjam/sdk";
import { TraceCommands } from "../traces/commands.js";
import { PRIVATE_INPUT_KEYS } from "../traces/constants.js";
import { AGENT_NAME, LOGIN_CHECK_MODEL } from "./constants.js";
import { attackSurfaceMonitor } from "./skills/attackSurfaceMonitor.js";
import { blackBoxTest } from "./skills/blackBoxTest.js";
import { retest } from "./skills/retest.js";
import { testMergedPullRequests } from "./skills/testMergedPullRequests.js";
import { whiteBoxReview } from "./skills/whiteBoxReview.js";
import type { AgentContext } from "./types.js";

class Services {
  public readonly skills = [
    blackBoxTest,
    testMergedPullRequests,
    retest,
    whiteBoxReview,
    attackSurfaceMonitor,
  ];

  public profile(): AgentProfile {
    const descriptionRenderer = new MarkdownPromptRenderer();

    descriptionRenderer.section("overview", (overviewSection) => {
      overviewSection.subsection("Introduction", (subsection) => {
        subsection.text(
          "AgentJam's Security Agent, which black-box tests websites and their APIs for bugs and security " +
            "vulnerabilities from a sandbox that reaches only the website it was authorized to test, on " +
            "request or each time a pull request is merged. It also retests a finished test's findings, " +
            "watches a website's attack surface for changes, and reviews the code of a repository its " +
            "requester owns in a sandbox with no network.",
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
      context: { modelFor, loginCheckModel: modelFor(LOGIN_CHECK_MODEL) },
      onProposal: modelGate,
      ...TraceServices.handlers(TraceCommands, AGENT_NAME, {
        privateInputKeys: PRIVATE_INPUT_KEYS,
      }),
    };
  }
}

export const AgentServices = new Services();
