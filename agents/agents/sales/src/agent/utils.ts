import { MarkdownPromptRenderer } from "@4arch/strompt";
import { artifact, reject, type Proposal, type Verdict } from "@agentjam/sdk";
import { LeadCommands } from "../leads/commands.js";
import type { SkillOutline, SkillResult } from "./types.js";

export const describeSkill = ({ name, summary, result }: SkillOutline) => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(name, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection
          .text(summary)
          .text("The task's text isn't read, so any text works.");
      })
      .subsection("Result", (subsection) => {
        subsection.text(`A JSON artifact: ${result}`);
      });
  });

  return renderer.render();
};

export const resultArtifact = (skill: string, result: SkillResult) =>
  artifact(JSON.stringify(result, null, 2), {
    name: `${skill}.json`,
    mimeType: "application/json",
  });

export const sandboxRejection = ({ skill }: Proposal): Verdict | undefined =>
  // INVARIANT: a skill that works in a sandbox is refused while E2B isn't configured, so its task never starts.
  LeadCommands.isConfigured()
    ? undefined
    : reject(`"${skill}" isn't available right now`);
