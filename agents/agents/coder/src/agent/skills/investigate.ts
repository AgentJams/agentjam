import { MarkdownPromptRenderer } from "@4arch/strompt";
import { defineSkill } from "@agentjam/sdk";
import { githubOAuth } from "../../connections/constants.js";
import { INVESTIGATION_FILE_PATH } from "../../pi/constants.js";
import { investigationFileSchema } from "../../pi/types.js";
import { RunServices } from "../../runs/services.js";
import type { Study } from "../../runs/types.js";
import {
  INVESTIGATE_PRICE,
  INVESTIGATE_SKILL_NAME,
  INVESTIGATION_ARTIFACT_KEY,
} from "../constants.js";
import { studyInputSchema } from "../types.js";
import {
  investigationArtifact,
  investigationReport,
  midTaskMessages,
  modelDescription,
} from "../utils.js";

export const investigateInputSchema = studyInputSchema(
  "investigate",
  modelDescription("The model that investigates"),
);

const description = () => {
  const skillRenderer = new MarkdownPromptRenderer();

  skillRenderer.section(INVESTIGATE_SKILL_NAME, (section) => {
    section
      .subsection("Description", (subsection) => {
        subsection.text(
          "Clones a GitHub repository into a cloud sandbox and has a coding agent answer the " +
            "question the task's text asks, such as whether a bug report, stack trace or log " +
            "describes a real bug, what its root cause is, and how to fix it. The coding agent " +
            "can run the repository's tests to reproduce the problem, but nothing is pushed. " +
            "Works on any repository the requester's GitHub account can read once they grant " +
            "the agent's GitHub App access to it.",
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          `investigation.json, under the artifact key "${INVESTIGATION_ARTIFACT_KEY}": ` +
            '{"realBug":true,"rootCause":"...","confidence":"low"|"medium"|"high","suggestedFix":"...","files":["..."]}, ' +
            "where files are the paths the fix would change, from the repository's root. The " +
            "same object is the task's structured output, so a schedule's follow-up can match " +
            'on it, such as {"realBug":true}. ' +
            "Also investigation.md, the same conclusion written for humans with a summary of " +
            `what was checked. ${midTaskMessages()}`,
        );
      });
  });

  return skillRenderer.render();
};

export const investigate = defineSkill({
  name: INVESTIGATE_SKILL_NAME,
  description: description(),
  price: INVESTIGATE_PRICE,
  connections: [githubOAuth],
  input: investigateInputSchema,
  output: investigationFileSchema,
  resumable: true,
  perform: async (task) => {
    const study: Study = {
      job: "investigation",
      keepsSession: true,
      activity: "Investigating",
      done: "Investigated",
      subject: "The investigation",
    };

    await RunServices.study(
      task,
      task.input,
      study,
      async (sandbox, run, repository) => {
        const investigation = await sandbox.readJsonFile(
          INVESTIGATION_FILE_PATH,
          investigationFileSchema,
        );

        if (investigation === undefined) {
          throw new Error(
            `The investigation ended without a valid investigation.json.\n\n${run.summary}`,
          );
        }

        await task.setOutput(
          { name: INVESTIGATE_SKILL_NAME, output: investigationFileSchema },
          investigation,
        );

        const media = await RunServices.deliverMedia(task, sandbox);

        await task.deliver(investigationArtifact(investigation));

        await task.deliver(
          investigationReport(
            repository.fullName,
            investigation,
            run.summary,
            media,
          ),
        );
      },
    );
  },
});
