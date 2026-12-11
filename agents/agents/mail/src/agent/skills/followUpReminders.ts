import { MarkdownPromptRenderer } from "@4arch/strompt";
import { QUERY_TOOL_NAMES } from "../../assistant/constants.js";
import { AssistantServices } from "../../assistant/services.js";
import { accountInputSchema } from "../../auth/types.js";
import { emailConnection } from "../../connections/constants.js";
import {
  FOLLOW_UP_REMINDERS_SKILL,
  MAIL_SKILL_HOLD_CENTS,
} from "../constants.js";
import { defineSkill } from "../types.js";
import {
  accountChoice,
  constructMailPrice,
  timetableScheduling,
} from "../utils.js";

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(FOLLOW_UP_REMINDERS_SKILL, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Finds the emails you sent that nobody has answered: the conversations where the last word is " +
            "yours, with how long each has waited. When you ask for drafts, it also writes a short " +
            "follow-up in each thread and saves it as a draft for you to review and send. It never " +
            "sends anything",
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

export const followUpReminders = defineSkill({
  name: FOLLOW_UP_REMINDERS_SKILL,
  description: description(),
  input: accountInputSchema.default({}),
  connections: [emailConnection],
  price: constructMailPrice(MAIL_SKILL_HOLD_CENTS, { low: 1, high: 20 }),
  perform: (task, { model }) =>
    AssistantServices.run(model, task, {
      description: description(),
      toolNames: [
        "searchEmails",
        "readThread",
        ...QUERY_TOOL_NAMES,
        "findUnanswered",
        "saveDraft",
      ],
      guidelines: [
        "Find the conversations still waiting for an answer with findUnanswered, over the user's " +
          "sent email. Unless the request names a period, check the email sent in the last 30 days, " +
          "and report what has waited 3 days or more",
        "Leave out what needs no answer: an email of the user's that closes a conversation, such " +
          "as a thank-you, and email to an address nobody reads, such as a no-reply address. Read " +
          "a thread with readThread when its subject doesn't settle it",
        "Answer with each conversation's recipient and subject, how many days it has waited, and " +
          "what the user asked for, longest waiting first",
        "Save a follow-up as a draft only when the request asks for drafts. Read the thread " +
          "first, write it as the reply-drafting guide says, and save it with saveDraft under " +
          'the thread\'s "threadId", leaving "to" and "subject" empty so it goes to the people ' +
          "the user's email went to. Save one draft a thread",
        "Nothing is sent. Finish with the drafts you saved, and that the user reviews and sends them",
      ],
      dated: true,
    }),
});
