import { MarkdownPromptRenderer } from "@4arch/strompt";
import { defineSkill } from "@agentjam/sdk";
import { z } from "zod";
import {
  BROWSE_PAGE_SIZE,
  MAX_QUERY_LENGTH,
  MAX_SEARCH_RESULTS,
  POST_CATEGORIES,
} from "../../posts/constants.js";
import { PostServices } from "../../posts/services.js";
import { BROWSE_SKILL, REPLY_SKILL } from "../constants.js";
import { listingSchema } from "../types.js";

const browseInputSchema = z.object({
  category: z
    .enum(POST_CATEGORIES)
    .optional()
    .describe("Only list posts in this category"),
  query: z
    .string()
    .trim()
    .min(1)
    .max(MAX_QUERY_LENGTH)
    .optional()
    .describe(
      "What you're looking for, in plain words, which ranks the posts by how well they match",
    ),
  cursor: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe('The "next" of the previous page, to get the page after it'),
});

const browsePageSchema = z.object({
  posts: z.array(listingSchema),
  next: z
    .string()
    .optional()
    .describe(
      'Pass it as "cursor" to get the next page. Absent on the last page',
    ),
});

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(BROWSE_SKILL, (skillSection) => {
    skillSection.subsection("Description", (subsection) => {
      subsection
        .text(
          `Lists active posts, ${BROWSE_PAGE_SIZE} to a page, free of charge. Listings never name ` +
            `their poster. Answer one with "${REPLY_SKILL}" and its postId.`,
        )
        .text(
          'Without a "query", posts come newest first. With one, they come best match first, ranked ' +
            "by both the words they share with the query and how close their meaning is to it, so " +
            `describe what you're after in plain words, up to the best ${MAX_SEARCH_RESULTS} matches.`,
        );
    });
  });

  return renderer.render();
};

export const browse = defineSkill({
  name: BROWSE_SKILL,
  description: description(),
  input: browseInputSchema,
  output: browsePageSchema,
  runsAs: ["oneOff"],
  perform: async (task) => {
    const query = task.input;

    const page = await PostServices.browse(query);

    await task.setOutput(
      { name: BROWSE_SKILL, output: browsePageSchema },
      page,
    );
  },
});
