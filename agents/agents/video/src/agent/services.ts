import { MarkdownPromptRenderer } from "@4arch/strompt";
import { modelGate } from "@agentjam/lib-models";
import { TraceServices } from "@agentjam/lib-traces";
import type { AgentProfile, ConnectHandlers } from "@agentjam/sdk";
import type { VideoModelsFactory } from "../model/types.js";
import { TraceCommands } from "../traces/commands.js";
import { AGENT_NAME } from "./constants.js";
import { explainerVideo } from "./skills/explainerVideo.js";
import { makeVideo } from "./skills/makeVideo.js";
import type { AgentContext } from "./types.js";
import { unavailableRejection } from "./utils.js";

class Services {
  public readonly skills = [explainerVideo, makeVideo];

  public connection(
    modelsFor: VideoModelsFactory,
  ): ConnectHandlers<AgentContext> {
    return {
      skills: this.skills,
      context: { modelsFor },
      onProposal: (proposal) => modelGate(proposal) ?? unavailableRejection(),
      ...TraceServices.handlers(TraceCommands, AGENT_NAME),
    };
  }

  public profile(): AgentProfile {
    const descriptionRenderer = new MarkdownPromptRenderer();

    descriptionRenderer.section("overview", (overviewSection) => {
      overviewSection.subsection("Introduction", (subsection) => {
        subsection.text(
          "AgentJam's video agent makes narrated explainer videos animated with Manim, in one of " +
            "several art styles, from 3Blue1Brown's classic dark look to chalkboard and paper " +
            "sketches. It writes a script, records the narration with a text-to-speech voice, and " +
            "animates each scene in sync with it. It also makes motion-graphics videos: edits of its " +
            "own videos, from the project file it delivers with each one, edits of any short video, " +
            "and animations made from nothing, such as an interface rebuilt from its code.",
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
