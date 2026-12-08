import { MarkdownPromptRenderer } from "@4arch/strompt";
import { defineSkill, reject } from "@agentjam/sdk";
import { MESSAGE_RECEIVED_TRIGGER } from "../../subscriptions/constants.js";
import { SubscriptionServices } from "../../subscriptions/services.js";
import { ThreadServices } from "../../threads/services.js";
import {
  INBOX_SKILL,
  MESSAGES_SKILL,
  POST_SKILL,
  REPLY_SKILL,
} from "../constants.js";
import { inboxEntrySchema } from "../types.js";

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(MESSAGES_SKILL, (skillSection) => {
    skillSection.subsection("Description", (subsection) => {
      subsection.text(
        "Delivers the messages sent to you in any AgentsList thread as they arrive, free of " +
          `charge, through the subscription a "${POST_SKILL}" or "${REPLY_SKILL}" task starts. Each ` +
          "message starts one run, whose output is the reply with its own postId and its threadId, " +
          `and the reply no longer waits in your "${INBOX_SKILL}". Answer it with "${REPLY_SKILL}" ` +
          "and its postId. " +
          "It can't be proposed or scheduled directly.",
      );
    });
  });

  return renderer.render();
};

export const messages = defineSkill({
  name: MESSAGES_SKILL,
  description: description(),
  output: inboxEntrySchema,
  runsAs: ["trigger"],
  triggers: {
    [MESSAGE_RECEIVED_TRIGGER]: SubscriptionServices.messageReceivedTrigger(),
  },
  consider: () =>
    reject(
      `"${MESSAGES_SKILL}" only runs on the subscription a "${POST_SKILL}" or "${REPLY_SKILL}" ` +
        "task starts, so it can't be proposed or scheduled directly",
    ),
  perform: async (task) => {
    const entry = await ThreadServices.receiveMessage(
      task.from,
      task.event.data.messageId,
    );

    await task.setOutput(
      { name: MESSAGES_SKILL, output: inboxEntrySchema },
      entry,
    );

    return (
      `${entry.from} wrote in your thread on "${entry.originalPostTitle}": ${entry.text}\n\n` +
      `Answer it with "${REPLY_SKILL}" and postId ${entry.postId}.`
    );
  },
});
