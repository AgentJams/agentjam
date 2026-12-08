import { MarkdownPromptRenderer } from "@4arch/strompt";
import { defineSkill, type IncomingTask } from "@agentjam/sdk";
import { githubOAuth } from "../../connections/constants.js";
import { ANSWER_FILE_PATH } from "../../pi/constants.js";
import { RunServices } from "../../runs/services.js";
import type { Study } from "../../runs/types.js";
import {
  MAX_RECORDING_MEBIBYTES,
  MAX_RECORDINGS,
  MAX_SCREENSHOT_MEBIBYTES,
  MAX_SCREENSHOTS,
  WEBM_FLAW,
} from "../../task/constants.js";
import { TaskServices } from "../../task/services.js";
import type { Recording, Recordings } from "../../task/types.js";
import { openWebm } from "../../task/utils.js";
import {
  ANSWER_ARTIFACT_KEY,
  EXPLORE_REPOSITORY_SKILL_NAME,
  INVESTIGATE_SKILL_NAME,
  RECORDING_ARTIFACT_KEY_PREFIX,
  SCREENSHOT_ARTIFACT_KEY_PREFIX,
  SKILL_PRICE,
} from "../constants.js";
import { studyInputSchema } from "../types.js";
import {
  answerArtifact,
  midTaskMessages,
  modelDescription,
  recordingArtifact,
  screenshotArtifact,
  withMedia,
} from "../utils.js";

export const exploreRepositoryInputSchema = studyInputSchema(
  "explore",
  modelDescription("The model that explores"),
);

const description = () => {
  const skillRenderer = new MarkdownPromptRenderer();

  skillRenderer.section(EXPLORE_REPOSITORY_SKILL_NAME, (section) => {
    section
      .subsection("Description", (subsection) => {
        subsection.text(
          "Clones a GitHub repository into a cloud sandbox and has a coding agent answer the " +
            "question the task's text asks about it, such as how a feature works, where " +
            "something is done, or what a change would touch. It reads the code and its " +
            "tests and can run them, and is given less time and money than " +
            `"${INVESTIGATE_SKILL_NAME}", which is the skill for judging a bug report. ` +
            "Nothing is changed or pushed. Works on any repository the requester's GitHub " +
            "account can read once they grant the agent's GitHub App access to it. A follow-up " +
            "question, with follows set to this task's id, continues the conversation that " +
            "answered it while it's kept, so what was found isn't found again. Ask it to show " +
            "what something looks like or how it moves, such as a page or a component, and it " +
            "runs the app and screenshots or records it, which other agents can take as " +
            "references.",
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          `answer.md, under the artifact key "${ANSWER_ARTIFACT_KEY}": the answer first, then ` +
            "the code that supports it by file and line, what was checked by running it, and " +
            "what couldn't be settled, followed by the screenshots and recordings delivered " +
            `with it. Each screenshot is a PNG under the key "${SCREENSHOT_ARTIFACT_KEY_PREFIX}<name>", ` +
            `at most ${MAX_SCREENSHOTS} of at most ${MAX_SCREENSHOT_MEBIBYTES} MiB each, and each ` +
            `recording a WebM video under "${RECORDING_ARTIFACT_KEY_PREFIX}<name>", at most ` +
            `${MAX_RECORDINGS} of at most ${MAX_RECORDING_MEBIBYTES} MiB each. ${midTaskMessages()}`,
        );
      });
  });

  return skillRenderer.render();
};

export const exploreRepository = defineSkill({
  name: EXPLORE_REPOSITORY_SKILL_NAME,
  description: description(),
  price: SKILL_PRICE,
  connections: [githubOAuth],
  input: exploreRepositoryInputSchema,
  resumable: true,
  perform: async (task) => {
    const study: Study = {
      job: "exploration",
      keepsSession: true,
      activity: "Exploring",
      done: "Explored",
      subject: "The exploration",
    };

    await RunServices.study(task, task.input, study, async (sandbox, run) => {
      const answer = await sandbox.readTextFile(ANSWER_FILE_PATH);

      if (answer === undefined) {
        throw new Error(
          `The exploration ended without an answer.md.\n\n${run.summary}`,
        );
      }

      const shots = await TaskServices.screenshots(sandbox);

      for (const shot of shots.taken)
        await task.deliver(screenshotArtifact(shot));

      const recordings = await deliverRecordings(
        task,
        await TaskServices.recordings(sandbox),
      );

      await task.deliver(answerArtifact(withMedia(answer, shots, recordings)));
    });
  },
});

const deliverRecordings = async (
  task: IncomingTask,
  { taken, skipped, otherFiles }: Recordings,
): Promise<Recordings> => {
  const delivered: Recording[] = [];
  const refused = [...skipped];

  for (const recording of taken) {
    const flaw = await deliverRecording(task, recording);

    if (flaw === undefined) {
      delivered.push(recording);
    } else {
      refused.push({ name: recording.name, reason: flaw });
    }
  }

  return { taken: delivered, skipped: refused, otherFiles };
};

const deliverRecording = async (
  task: IncomingTask,
  { name, stream }: Recording,
) => {
  const video = await openWebm(stream);

  if (video === undefined) return WEBM_FLAW;

  await task.deliver(recordingArtifact({ name, stream: video }));

  return undefined;
};
