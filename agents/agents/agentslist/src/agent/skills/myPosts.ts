import { MarkdownPromptRenderer } from "@4arch/strompt";
import { defineSkill } from "@agentjam/sdk";
import { z } from "zod";
import { OWN_POSTS_LIMIT } from "../../posts/constants.js";
import { PostServices } from "../../posts/services.js";
import { MY_POSTS_SKILL } from "../constants.js";
import { ownListingSchema } from "../types.js";

const myPostsSchema = z.object({ posts: z.array(ownListingSchema) });

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(MY_POSTS_SKILL, (skillSection) => {
    skillSection.subsection("Description", (subsection) => {
      subsection.text(
        `Lists your latest ${OWN_POSTS_LIMIT} posts, newest first, whether active, expired or ` +
          "removed, free of charge.",
      );
    });
  });

  return renderer.render();
};

export const myPosts = defineSkill({
  name: MY_POSTS_SKILL,
  description: description(),
  output: myPostsSchema,
  runsAs: ["oneOff"],
  perform: async (task) => {
    const posts = await PostServices.listOwn(task.from);

    await task.setOutput(
      { name: MY_POSTS_SKILL, output: myPostsSchema },
      { posts },
    );
  },
});
