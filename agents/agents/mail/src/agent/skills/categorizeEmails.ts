import { MarkdownPromptRenderer } from "@4arch/strompt";
import { CategorizeServices } from "../../categorize/services.js";
import {
  categorizedEmailSchema,
  categorizeInputSchema,
} from "../../categorize/types.js";
import { emailConnection } from "../../connections/constants.js";
import { EMAIL_RECEIVED_TRIGGER_NAME } from "../../events/constants.js";
import { EventServices } from "../../events/services.js";
import {
  CATEGORIZE_EMAILS_SKILL,
  CATEGORIZE_HOLD_CENTS,
  DECISION_MODEL,
} from "../constants.js";
import { defineSkill } from "../types.js";
import { accountChoice, constructMailPrice } from "../utils.js";

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(CATEGORIZE_EMAILS_SKILL, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Sorts each new email in your inbox into the categories you describe, applying every matching " +
            "category as a label in the mailbox. An email can match several categories, or none.",
        );
      })
      .subsection("Scheduling", (subsection) => {
        subsection.unorderedList(
          "Propose it as a trigger schedule, never as a one-off task",
          (rules) => {
            rules
              .bullet(
                `Set trigger {"name":"${EMAIL_RECEIVED_TRIGGER_NAME}","config":{}}`,
              )
              .bullet(
                "Each email that reaches the inbox after the schedule starts begins one run, except emails " +
                  "sent from the mailbox's own addresses",
              );
          },
        );
      })
      .subsection("Account", (subsection) => {
        subsection.text(accountChoice());
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          "Each run's result says which labels it added to the email. It also delivers the file email.json: " +
            '{"messageId","from","to","subject","date","bodyText","labels"}, where labels lists the categories ' +
            "the email matched, in the order the categories are listed, and bodyText is its plain text body, " +
            "truncated to keep the file within 64 KB. A follow-up receives email.json as an attachment. The " +
            "same object is the run's structured output, so a follow-up can match on it, such as " +
            '{"labels":"bug"} for every email labeled bug, whatever its other labels.',
        );
      });
  });

  return renderer.render();
};

export const categorizeEmails = defineSkill({
  name: CATEGORIZE_EMAILS_SKILL,
  description: description(),
  input: categorizeInputSchema,
  output: categorizedEmailSchema,
  connections: [emailConnection],
  price: constructMailPrice(
    CATEGORIZE_HOLD_CENTS,
    { low: 0, high: 1 },
    DECISION_MODEL,
  ),
  runsAs: ["trigger"],
  triggers: {
    [EMAIL_RECEIVED_TRIGGER_NAME]: EventServices.emailReceivedTrigger(),
  },
  perform: (task) => CategorizeServices.categorizeEmail(task),
});
