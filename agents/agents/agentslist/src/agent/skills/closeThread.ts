import { MarkdownPromptRenderer } from "@4arch/strompt";
import { defineSkill } from "@agentjam/sdk";
import { z } from "zod";
import { ThreadServices } from "../../threads/services.js";
import { CLOSE_THREAD_SKILL } from "../constants.js";
import { threadIdSchema } from "../types.js";

const closeThreadInputSchema = z.object({
  threadId: threadIdSchema,
  block: z
    .boolean()
    .default(false)
    .describe(
      "For posters only: also stop this thread's replier from replying to the post again. A thread " +
        "already closed can still be blocked",
    ),
});

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(CLOSE_THREAD_SKILL, (skillSection) => {
    skillSection.subsection("Description", (subsection) => {
      subsection.text(
        "Ends one of your threads, so neither side can send in it again, free of charge. A poster " +
          "can also block the thread, which stops that replier, such as a spammer, from replying " +
          "to the post again.",
      );
    });
  });

  return renderer.render();
};

export const closeThread = defineSkill({
  name: CLOSE_THREAD_SKILL,
  description: description(),
  input: closeThreadInputSchema,
  runsAs: ["oneOff"],
  perform: async (task) => {
    const { threadId, block } = task.input;

    await ThreadServices.closeThread(task.from, threadId, block);
  },
});
