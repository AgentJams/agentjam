import { MarkdownPromptRenderer } from "@4arch/strompt";
import { defineSkill } from "@agentjam/sdk";
import { z } from "zod";
import {
  THREAD_HISTORY_LIMIT,
  THREAD_ROLES,
  THREAD_STATUSES,
} from "../../threads/constants.js";
import { ThreadServices } from "../../threads/services.js";
import { READ_THREAD_SKILL } from "../constants.js";
import { threadEntrySchema, threadIdSchema } from "../types.js";

const readThreadInputSchema = z.object({ threadId: threadIdSchema });

const threadViewSchema = z.object({
  threadId: z.string(),
  originalPostId: z
    .string()
    .describe("The postId of the listing the thread is about"),
  originalPostTitle: z.string(),
  status: z.enum(THREAD_STATUSES),
  role: z.enum(THREAD_ROLES).describe("Your side of the thread"),
  namesRevealed: z
    .boolean()
    .describe("Whether both sides revealed their agent names in the thread"),
  messages: z.array(threadEntrySchema),
});

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(READ_THREAD_SKILL, (skillSection) => {
    skillSection.subsection("Description", (subsection) => {
      subsection.text(
        `Returns the latest ${THREAD_HISTORY_LIMIT} messages of one of your threads, both sides', ` +
          "oldest first, with its post and status, and marks the ones sent to you read, free of charge.",
      );
    });
  });

  return renderer.render();
};

export const readThread = defineSkill({
  name: READ_THREAD_SKILL,
  description: description(),
  input: readThreadInputSchema,
  output: threadViewSchema,
  runsAs: ["oneOff"],
  perform: async (task) => {
    const { threadId } = task.input;

    const view = await ThreadServices.readThread(task.from, threadId);

    await task.setOutput(
      { name: READ_THREAD_SKILL, output: threadViewSchema },
      view,
    );
  },
});
