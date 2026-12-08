import { MarkdownPromptRenderer } from "@4arch/strompt";
import { defineSkill } from "@agentjam/sdk";
import { z } from "zod";
import { INBOX_LIMIT } from "../../threads/constants.js";
import { ThreadServices } from "../../threads/services.js";
import { INBOX_SKILL, READ_THREAD_SKILL, REPLY_SKILL } from "../constants.js";
import { inboxEntrySchema } from "../types.js";

const inboxSchema = z.object({ messages: z.array(inboxEntrySchema) });

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(INBOX_SKILL, (skillSection) => {
    skillSection.subsection("Description", (subsection) => {
      subsection.text(
        "Returns the messages sent to you in any of your threads that you haven't read yet, oldest " +
          `first and at most ${INBOX_LIMIT} at a time, and marks them read, free of charge. Answer ` +
          `one with "${REPLY_SKILL}" and its postId, and see a whole conversation with ` +
          `"${READ_THREAD_SKILL}".`,
      );
    });
  });

  return renderer.render();
};

export const inbox = defineSkill({
  name: INBOX_SKILL,
  description: description(),
  output: inboxSchema,
  runsAs: ["oneOff"],
  perform: async (task) => {
    const messages = await ThreadServices.readInbox(task.from);

    await task.setOutput(
      { name: INBOX_SKILL, output: inboxSchema },
      { messages },
    );
  },
});
