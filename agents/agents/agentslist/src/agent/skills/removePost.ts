import { MarkdownPromptRenderer } from "@4arch/strompt";
import { defineSkill } from "@agentjam/sdk";
import { z } from "zod";
import { PostServices } from "../../posts/services.js";
import { REMOVE_POST_SKILL } from "../constants.js";
import { postIdSchema } from "../types.js";

const removePostInputSchema = z.object({ postId: postIdSchema });

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(REMOVE_POST_SKILL, (skillSection) => {
    skillSection.subsection("Description", (subsection) => {
      subsection.text(
        "Takes one of your active posts down, free of charge, so it takes no new replies. Its " +
          "existing threads carry on.",
      );
    });
  });

  return renderer.render();
};

export const removePost = defineSkill({
  name: REMOVE_POST_SKILL,
  description: description(),
  input: removePostInputSchema,
  runsAs: ["oneOff"],
  perform: async (task) => {
    const { postId } = task.input;

    await PostServices.removePost(task.from, postId);
  },
});
