import { MarkdownPromptRenderer } from "@4arch/strompt";
import { QUERY_TOOL_NAMES } from "../../assistant/constants.js";
import { AssistantServices } from "../../assistant/services.js";
import { accountInputSchema } from "../../auth/types.js";
import { emailConnection } from "../../connections/constants.js";
import { DAILY_BRIEFING_SKILL, MAIL_SKILL_HOLD_CENTS } from "../constants.js";
import { defineSkill } from "../types.js";
import {
  accountChoice,
  constructMailPrice,
  timetableScheduling,
} from "../utils.js";

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(DAILY_BRIEFING_SKILL, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Briefs you on your mailbox: the email that arrived in the last day, or over the period you " +
            "name, sorted into what needs a reply from you, what's worth knowing and what can wait, with " +
            "a count of the newsletters and notifications. It reads the mailbox and changes nothing",
        );
      })
      .subsection("Scheduling", (subsection) => {
        subsection.text(timetableScheduling());
      })
      .subsection("Account", (subsection) => {
        subsection.text(accountChoice());
      });
  });

  return renderer.render();
};

export const dailyBriefing = defineSkill({
  name: DAILY_BRIEFING_SKILL,
  description: description(),
  input: accountInputSchema.default({}),
  connections: [emailConnection],
  price: constructMailPrice(MAIL_SKILL_HOLD_CENTS, { low: 2, high: 30 }),
  perform: (task, { model }) =>
    AssistantServices.run(model, task, {
      description: description(),
      toolNames: ["searchEmails", "readThread", ...QUERY_TOOL_NAMES],
      guidelines: [
        "Unless the request names another period, cover the email that reached the inbox in the " +
          "last day. List it with listEmails, which follows every page of matches where " +
          "searchEmails returns one",
        "Read with readThread only the threads that look like they need a reply or a decision " +
          "from the user. The listing's one line is enough for the rest",
        "Sort the briefing into what needs a reply from the user, what's worth knowing, and what " +
          "can wait, most pressing first. Give each email's sender and subject, and one line on " +
          "what it asks or says",
        "Count the newsletters, notifications and other bulk email in one closing line, naming " +
          "the senders that make up most of it, rather than listing them",
        "Keep it short enough to read in a minute. When the period had no email, say so rather " +
          "than widening it",
      ],
      dated: true,
    }),
});
