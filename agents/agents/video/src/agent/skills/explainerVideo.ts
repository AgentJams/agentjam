import { MarkdownPromptRenderer } from "@4arch/strompt";
import { z } from "zod";
import {
  CHECKPOINT_LEVELS,
  CHECKPOINT_TIMEOUT_MS,
} from "../../checkpoint/constants.js";
import { ExplainerServices } from "../../explainer/services.js";
import { modelChoiceSchema } from "../../model/types.js";
import { PROJECT_FILE } from "../../production/constants.js";
import {
  MAX_STYLE_NOTES_CHARS,
  STYLE_IDS,
  STYLE_PACKS,
} from "../../style/constants.js";
import {
  DEFAULT_DURATION_SECONDS,
  EXPLAINER_MIN_AUTHORIZED_CENTS,
  EXPLAINER_SKILL,
  MAKE_SKILL,
  MARKUP_BPS,
  MAX_DURATION_SECONDS,
  MAX_TOPIC_CHARS,
  MIN_DURATION_SECONDS,
} from "../constants.js";
import { defineSkill } from "../types.js";
import { explainerOutput } from "../utils.js";

const explainerInputSchema = z.object({
  topic: z
    .string()
    .trim()
    .min(1)
    .max(MAX_TOPIC_CHARS)
    .describe("What the video explains, with any points it must cover"),
  audience: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Who the video is for, such as "high school students"'),
  durationSeconds: z
    .number()
    .int()
    .min(MIN_DURATION_SECONDS)
    .max(MAX_DURATION_SECONDS)
    .default(DEFAULT_DURATION_SECONDS)
    .describe("The video's target length, in seconds"),
  style: z
    .enum([...STYLE_IDS, "auto"])
    .default("auto")
    .describe(
      'The art style, or "auto" to try three fitting styles on the opening and keep the best',
    ),
  styleNotes: z
    .string()
    .trim()
    .min(1)
    .max(MAX_STYLE_NOTES_CHARS)
    .optional()
    .describe(
      'What the requester wants from the look, which guides an "auto" choice',
    ),
  checkpoints: z
    .enum(CHECKPOINT_LEVELS)
    .default("none")
    .describe(
      'When to stop and ask the requester. "none" never asks, "key" asks about the script and the style, and ' +
        '"all" also asks about the storyboard before the full render',
    ),
  ...modelChoiceSchema.shape,
});

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(EXPLAINER_SKILL, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Makes a narrated, animated explainer video on a topic. It suits math, science, " +
            "algorithms and other ideas that diagrams, graphs and equations can explain, rather " +
            "than topics that need photographs or footage. A video takes several minutes to make.",
        );
      })
      .subsection("Checkpoints", (subsection) => {
        subsection.text(
          "At a checkpoint, the agent delivers the result to look at, such as script-draft.md, " +
            "the style stills or the storyboard sheets, and sends a message about the task. Reply " +
            '"approve" to go on, name a style to pick it, or describe what to change, and only ' +
            "what your changes touch is made again. Without a reply within " +
            `${CHECKPOINT_TIMEOUT_MS / 60_000} minutes, the agent goes on as is. Use checkpoints ` +
            "only when someone can answer.",
        );
      })
      .subsection("Styles", (subsection) => {
        subsection.unorderedList("The styles are:", (styles) => {
          Object.values(STYLE_PACKS).forEach(({ id, summary }) =>
            styles.bullet(`"${id}": ${summary}`),
          );
        });
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          "explainer.mp4, a 1080p video; script.json, the script with the start and end of " +
            "every scene and line of narration in the video, in seconds; qc.json, the agent's " +
            "quality checks of the script, narration, scenes and finished video, with any issues " +
            `that remain; and ${PROJECT_FILE}, the video's script, style, scene code and narration, ` +
            `to attach to an "${MAKE_SKILL}" task to change the video later.`,
        );
      });
  });

  return renderer.render();
};

export const explainerVideo = defineSkill({
  name: EXPLAINER_SKILL,
  description: description(),
  input: explainerInputSchema,
  runsAs: ["oneOff"],
  price: {
    model: "cost_plus",
    markupBps: MARKUP_BPS,
    minAuthorizedCents: EXPLAINER_MIN_AUTHORIZED_CENTS,
    currency: "usd",
  },
  perform: async (task, { modelsFor }) => {
    const { checkpoints, model, ...brief } = task.input;

    return explainerOutput(
      await ExplainerServices.produce(brief, {
        models: modelsFor(model),
        task,
        checkpoints,
      }),
    );
  },
});
