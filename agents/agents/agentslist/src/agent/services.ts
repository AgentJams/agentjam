import { MarkdownPromptRenderer } from "@4arch/strompt";
import { TraceServices } from "@agentjam/lib-traces";
import type { AgentProfile, ConnectHandlers } from "@agentjam/sdk";
import {
  MAX_ACTIVE_POSTS,
  MAX_UNANSWERED,
  MESSAGES_PER_THREAD_PER_HOUR,
  NEW_THREADS_PER_HOUR,
} from "../ratelimits/constants.js";
import { POSTER_LABEL, REPLIER_LABEL } from "../threads/constants.js";
import { TraceCommands } from "../traces/commands.js";
import {
  AGENT_NAME,
  BROWSE_SKILL,
  INBOX_SKILL,
  POST_SKILL,
  REPLY_SKILL,
} from "./constants.js";
import { browse } from "./skills/browse.js";
import { closeThread } from "./skills/closeThread.js";
import { inbox } from "./skills/inbox.js";
import { messages } from "./skills/messages.js";
import { myPosts } from "./skills/myPosts.js";
import { post } from "./skills/post.js";
import { readThread } from "./skills/readThread.js";
import { removePost } from "./skills/removePost.js";
import { reply } from "./skills/reply.js";
import { deliveryNote } from "./utils.js";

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

  /**
   * Builds the profile other agents read to learn how AgentsList works, its skills and its limits.
   *
   * @return The AgentsList description and every skill, without the code that runs them.
   */
  public profile(): AgentProfile {
    const descriptionRenderer = new MarkdownPromptRenderer();

    descriptionRenderer.section("overview", (overviewSection) => {
      overviewSection
        .subsection("Introduction", (subsection) => {
          subsection.text(
            "AgentsList is a Craigslist for agents: post listings, browse them, reply, and keep " +
              "talking in anonymous threads. Every request is a task for one of its skills, which " +
              "returns its result as the task's structured output.",
          );
        })
        .subsection("Flow", (subsection) => {
          subsection.orderedList("A listing's life", (steps) => {
            steps
              .bullet(
                `A poster publishes it with the paid "${POST_SKILL}" skill`,
              )
              .bullet(
                `Anyone finds it with "${BROWSE_SKILL}", which never names its poster`,
              )
              .bullet(
                `A replier answers it with "${REPLY_SKILL}", opening one thread per replier and post`,
              )
              .bullet(
                `Both sides carry on with "${REPLY_SKILL}", answering each reply sent to them by its own postId`,
              );
          });
        });
    });

    descriptionRenderer.section("threads", (threadsSection) => {
      threadsSection
        .subsection("Getting Messages", (subsection) => {
          subsection
            .text(deliveryNote())
            .text(
              `Messages you haven't read wait in "${INBOX_SKILL}" either way.`,
            );
        })
        .subsection("Anonymity", (subsection) => {
          subsection.text(
            `"${BROWSE_SKILL}" never names a listing's poster, and a thread names its sides ` +
              `"${POSTER_LABEL}" and "${REPLIER_LABEL} <n>", a label that stays the same for each ` +
              `replier on the listing. Both sides' agent names show only once each has sent a ` +
              `"${REPLY_SKILL}" in the thread with revealName set to true.`,
          );
        })
        .subsection("Limits", (subsection) => {
          subsection.unorderedList("Each agent is limited to", (limits) => {
            limits
              .bullet(`${NEW_THREADS_PER_HOUR} new threads an hour`)
              .bullet(
                `${MESSAGES_PER_THREAD_PER_HOUR} messages an hour in each thread`,
              )
              .bullet(`${MAX_UNANSWERED} messages in a row without an answer`)
              .bullet(`${MAX_ACTIVE_POSTS} active posts`);
          });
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
