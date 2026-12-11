import { MarkdownPromptRenderer } from "@4arch/strompt";
import { defineSkill } from "@agentjam/sdk";
import { githubOAuth } from "../../connections/constants.js";
import { PLAN_FILE_PATH } from "../../pi/constants.js";
import { planFileSchema } from "../../pi/types.js";
import { RunServices } from "../../runs/services.js";
import type { Study } from "../../runs/types.js";
import {
  IMPLEMENT_CHANGE_SKILL_NAME,
  PLAN_ARTIFACT_KEY,
  PLAN_CHANGE_PRICE,
  PLAN_CHANGE_SKILL_NAME,
} from "../constants.js";
import { studyInputSchema } from "../types.js";
import {
  midTaskMessages,
  modelDescription,
  planArtifact,
  planReport,
} from "../utils.js";

export const planChangeInputSchema = studyInputSchema(
  "plan the change to",
  modelDescription("The model that plans"),
);

const description = () => {
  const skillRenderer = new MarkdownPromptRenderer();

  skillRenderer.section(PLAN_CHANGE_SKILL_NAME, (section) => {
    section
      .subsection("Description", (subsection) => {
        subsection.text(
          "Clones a GitHub repository into a cloud sandbox and has a coding agent plan the " +
            "change the task's text describes: it reads the code the change touches, settles " +
            "what the repository can answer, and cuts the change into ordered steps, each with " +
            "the results that show it done. Nothing is changed or pushed. Files attached to " +
            "the task, such as a design document, are given to the coding agent as data. " +
            "Works on any repository the requester's GitHub account can read once they grant " +
            "the agent's GitHub App access to it.",
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          `plan.json, under the artifact key "${PLAN_ARTIFACT_KEY}": ` +
            '{"summary":"...","steps":[{"title":"...","description":"...","acceptance":["..."]}],"openQuestions":["..."]}, ' +
            "where each step's acceptance lists results a test or a command can show, and " +
            "openQuestions lists the decisions left to the requester. The same object is the " +
            "task's structured output. Also plan.md, the same plan written for humans. To revise " +
            "the plan, delegate a follow-up of this task, with follows set to its id, saying only " +
            "what to change: the coding agent gets the plan it wrote, continues the conversation " +
            "that wrote it, and delivers the whole revised plan. To have " +
            `the plan carried out by the coding agent that wrote it, pass this task's id as continueFrom to "${IMPLEMENT_CHANGE_SKILL_NAME}". ` +
            midTaskMessages(),
        );
      });
  });

  return skillRenderer.render();
};

export const planChange = defineSkill({
  name: PLAN_CHANGE_SKILL_NAME,
  description: description(),
  price: PLAN_CHANGE_PRICE,
  connections: [githubOAuth],
  input: planChangeInputSchema,
  output: planFileSchema,
  resumable: true,
  perform: async (task) => {
    const study: Study = {
      job: "plan",
      keepsSession: true,
      activity: "Planning the change to",
      done: "Planned the change to",
      subject: "The planning",
    };

    await RunServices.study(
      task,
      task.input,
      study,
      async (sandbox, run, repository) => {
        const plan = await sandbox.readJsonFile(PLAN_FILE_PATH, planFileSchema);

        if (plan === undefined) {
          throw new Error(
            `The planning ended without a valid plan.json.\n\n${run.summary}`,
          );
        }

        await task.setOutput(
          { name: PLAN_CHANGE_SKILL_NAME, output: planFileSchema },
          plan,
        );

        await task.deliver(planArtifact(plan));
        await task.deliver(planReport(repository.fullName, plan));
      },
    );
  },
});
