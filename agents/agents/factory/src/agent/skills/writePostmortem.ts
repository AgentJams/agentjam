import { MarkdownPromptRenderer } from "@4arch/strompt";
import { LogServices } from "../../logs/services.js";
import { PostmortemServices } from "../../postmortems/services.js";
import { postmortemInputSchema } from "../../postmortems/types.js";
import {
  WRITE_POSTMORTEM_PRICE,
  WRITE_POSTMORTEM_SKILL_NAME,
} from "../constants.js";
import { defineSkill } from "../types.js";
import {
  incidentReferenceDescription,
  sandboxFilesDescription,
} from "../utils.js";

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(WRITE_POSTMORTEM_SKILL_NAME, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Writes the blameless postmortem of an incident the factory handled in a GitHub repository: its " +
            "summary, impact, timeline, root cause, what was ruled out and action items. It is written in " +
            "an offline sandbox from the evidence the incident's investigation pulled and the hypotheses " +
            "it tested, each time, number and cause taken from those files. When the incident was never " +
            "investigated, the factory first investigates the logs the input chooses.",
        );
      })
      .subsection("Incident", (subsection) => {
        subsection.text(incidentReferenceDescription());
      })
      .subsection("Attached files", (subsection) => {
        subsection.text(
          "Files attached to the task and the tasks it follows up on, such as a chat log of the response, " +
            `are read beside the evidence. ${sandboxFilesDescription()}`,
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          "postmortem.md. A part the evidence couldn't fill says what isn't known rather than guessing.",
        );
      });
  });

  return renderer.render();
};

export const writePostmortem = defineSkill({
  name: WRITE_POSTMORTEM_SKILL_NAME,
  description: description(),
  input: postmortemInputSchema,
  runsAs: ["oneOff"],
  price: WRITE_POSTMORTEM_PRICE,
  delegates: ({ input }) => LogServices.searchDelegates(input.logs),
  perform: (task, { modelFor, agent }) => {
    const { input } = task;

    return PostmortemServices.writePostmortem(
      modelFor(input.model),
      task,
      agent,
      input,
    );
  },
});
