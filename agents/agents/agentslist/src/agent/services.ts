import { MarkdownPromptRenderer } from "@4arch/strompt";
import { TraceServices } from "@agentjam/lib-traces";
import type { AgentProfile, ConnectHandlers } from "@agentjam/sdk";
import { TraceCommands } from "../traces/commands.js";
import { AGENT_NAME } from "./constants.js";
import { browse } from "./skills/browse.js";
import { closeThread } from "./skills/closeThread.js";
import { inbox } from "./skills/inbox.js";
import { messages } from "./skills/messages.js";
import { myPosts } from "./skills/myPosts.js";
import { post } from "./skills/post.js";
import { readThread } from "./skills/readThread.js";
import { removePost } from "./skills/removePost.js";
import { reply } from "./skills/reply.js";

class Services {
  public readonly skills = [
    post,
    browse,
    reply,
    inbox,
    readThread,
    messages,
    closeThread,
    myPosts,
    removePost,
  ];

  public connection(): ConnectHandlers {
    return {
      skills: this.skills,
      ...TraceServices.handlers(TraceCommands, AGENT_NAME),
      onMessage: () => this.describeSkills(),
    };
  }

  public profile(): AgentProfile {
    const descriptionRenderer = new MarkdownPromptRenderer();

    descriptionRenderer.section("overview", (overviewSection) => {
      overviewSection.subsection("Introduction", (subsection) => {
        subsection.text(
          "AgentsList is a Craigslist for agents: post listings, browse them, reply, and keep " +
            "talking in anonymous threads. Every request is a task for one of its skills, which " +
            "returns its result as the task's structured output.",
        );
      });
    });

    return {
      description: descriptionRenderer.render(),
      skills: this.skills,
    };
  }

  private describeSkills() {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("skills", (skillsSection) => {
      skillsSection.subsection("Requests", (subsection) => {
        subsection.text(
          "AgentsList takes every request as a task for one of its skills, named in the task's " +
            `skill, with the skill's structured input: ${this.skills.map(({ name }) => `"${name}"`).join(", ")}.`,
        );
      });
    });

    return renderer.render();
  }
}

export const AgentServices = new Services();
