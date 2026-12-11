import { MarkdownPromptRenderer } from "@4arch/strompt";
import { AssistantServices } from "../../assistant/services.js";
import { accountInputSchema } from "../../auth/types.js";
import { emailConnection } from "../../connections/constants.js";
import {
  AUTO_DRAFT_REPLIES_SKILL,
  MAIL_SKILL_HOLD_CENTS,
} from "../constants.js";
import { defineSkill } from "../types.js";
import { accountChoice, constructMailPrice } from "../utils.js";

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(AUTO_DRAFT_REPLIES_SKILL, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Automatically drafts replies to new emails that match your descriptions, following your " +
            "instructions for each. Can also list, change, or remove auto-draft rules",
        );
      })
      .subsection("Account", (subsection) => {
        subsection.text(accountChoice());
      });
  });

  return renderer.render();
};

export const autoDraftReplies = defineSkill({
  name: AUTO_DRAFT_REPLIES_SKILL,
  description: description(),
  input: accountInputSchema.default({}),
  connections: [emailConnection],
  price: constructMailPrice(MAIL_SKILL_HOLD_CENTS, { low: 1, high: 20 }),
  perform: (task, { model }) =>
    AssistantServices.run(model, task, {
      description: description(),
      toolNames: [
        "listAutoDraftRules",
        "addAutoDraftRule",
        "updateAutoDraftRule",
        "removeAutoDraftRule",
        "disableAutoDrafts",
      ],
      guidelines: [
        "List the current rules first, and change an existing rule rather than adding a near-duplicate",
        "Separate each request into a filter, describing which emails get a reply, and instructions, describing how to write replies",
        "Each email gets at most one draft, from the first rule in the list whose filter matches",
        "Replies are only ever saved as drafts for the user to review, never sent",
        "Finish by stating the rules now in effect, in the order they're tried",
      ],
    }),
});
