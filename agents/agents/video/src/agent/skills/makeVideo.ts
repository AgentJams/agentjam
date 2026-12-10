import { MarkdownPromptRenderer } from "@4arch/strompt";
import { accept, artifact, reject, type TaskOutput } from "@agentjam/sdk";
import {
  MAX_EDIT_IMAGES,
  MAX_EDIT_INPUT_BYTES,
  MAX_EDIT_INPUT_SECONDS,
  MAX_REFERENCE_FILES,
  MAX_REFERENCE_TEXT_BYTES,
  MAX_REFERENCE_VIDEO_BYTES,
} from "../../editing/constants.js";
import { EditingServices } from "../../editing/services.js";
import type { EditContext, EditSource } from "../../editing/types.js";
import { MAX_RECAP_FILE_BYTES } from "../../followUp/constants.js";
import { FollowUpServices } from "../../followUp/services.js";
import { editInputSchema, type EditInput } from "../../followUp/types.js";
import {
  MAX_GUIDANCE_FILES,
  MAX_GUIDANCE_PDF_BYTES,
} from "../../guidance/constants.js";
import { PROJECT_FILE } from "../../production/constants.js";
import {
  EDIT_PROJECT_FILE,
  EDITED_FILE,
  STORYBOARD_ARTIFACT,
} from "../../studio/constants.js";
import { StudioServices } from "../../studio/services.js";
import {
  EDIT_MIN_AUTHORIZED_CENTS,
  EXPLAINER_SKILL,
  MAKE_SKILL,
  MARKUP_BPS,
} from "../constants.js";
import { defineSkill } from "../types.js";
import { explainerOutput, json } from "../utils.js";

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(MAKE_SKILL, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.unorderedList(
          "Makes or edits a video as instructed. Start from one of:",
          (starts) => {
            starts
              .bullet(
                `${PROJECT_FILE} from an "${EXPLAINER_SKILL}" task, attached, to change the explainer's script, ` +
                  "style or scenes. Only what the changes touch is narrated, animated and rendered again",
              )
              .bullet(
                `Any MP4, MOV, WebM or MKV video up to ${MAX_EDIT_INPUT_SECONDS / 60} minutes and ` +
                  `${MAX_EDIT_INPUT_BYTES / 1024 ** 3} GB, attached, such as footage of someone speaking, to cut its ` +
                  "retakes and dead air and add motion graphics timed to what is said: titles, text behind the " +
                  "speaker, lower-thirds, callouts, diagrams, captions and new narration",
              )
              .bullet(
                "A blank canvas, set in the input with its length and shape, to make a video from nothing, such as " +
                  "an animation of a product's interface, a diagram or a title sequence, with narration if asked",
              );
          },
        );

        subsection.text(
          "A video is made the way a motion designer would make it. Each graphic is built as an animated " +
            "composition in the colors and fonts you ask for, and the finished video is checked against every " +
            `direction you gave, one at a time. Attach up to ${MAX_EDIT_IMAGES} PNG, JPEG or WebP images, such as ` +
            "a logo or screenshots of an interface, to have them used in it or rebuilt from.",
        );

        subsection.text(
          `Attach up to ${MAX_REFERENCE_FILES} code and markup files to build from, such as React components, CSS, ` +
            `HTML, SVG or a Markdown answer explaining an interface, each up to ${MAX_REFERENCE_TEXT_BYTES / 1024} KB. ` +
            "They are copied into the project as they are, so a component's layout, colors and motion are " +
            "rebuilt faithfully rather than from a description. Attach the theme's CSS variables with a " +
            "component styled by Tailwind, so its classes resolve to real colors. On a canvas, attached videos, such as a " +
            `recording of the interface up to ${MAX_REFERENCE_VIDEO_BYTES / 1024 ** 2} MB, are references to ` +
            "rebuild from, not footage.",
        );

        subsection.text(
          "Ask for clips, such as a vertical teaser and a square recap, to have the edit delivered as clips cut " +
            "from it instead of one video, each in its own shape with the speaker kept in frame, its own graphics, " +
            "sound and captions.",
        );

        subsection.text(
          `Attach up to ${MAX_GUIDANCE_FILES} text, Markdown or PDF documents (PDFs up to ` +
            `${MAX_GUIDANCE_PDF_BYTES / (1024 * 1024)} MB), such as a brief or the script the speaker read, to guide ` +
            "the edit. A direction written beside a line of a script is carried out where that line is said.",
        );
      })
      .subsection("Follow-ups", (subsection) => {
        subsection.text(
          `To change a video this agent made or edited, propose "${MAKE_SKILL}" as a follow-up of that task, ` +
            "with the new instructions and nothing attached, or only new images, documents and code. It revises " +
            "the earlier project or edit, keeping what the instructions don't change, and keeps the canvas it was " +
            "made on.",
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          `For a project file, the same files as "${EXPLAINER_SKILL}", with a new ${PROJECT_FILE}. ` +
            `For a video, ${EDITED_FILE}, or clip-<name>.mp4 and clip-<name>.srt for each clip in its place; ` +
            `${EDIT_PROJECT_FILE}, the project a follow-up changes; ${STORYBOARD_ARTIFACT}, the shots the edit is ` +
            "made of; captions.srt when captions were written for one video; and qc.json, the agent's checks of " +
            "the edit, with its verdict on each direction you gave.",
        );
      });
  });

  return renderer.render();
};

export const makeVideo = defineSkill({
  name: MAKE_SKILL,
  description: description(),
  input: editInputSchema,
  runsAs: ["oneOff"],
  resumable: true,
  price: {
    model: "cost_plus",
    markupBps: MARKUP_BPS,
    minAuthorizedCents: EDIT_MIN_AUTHORIZED_CENTS,
    currency: "usd",
  },
  consider: (proposal) => {
    const problem = FollowUpServices.findSourceProblem(proposal);

    return problem === undefined ? accept() : reject(problem);
  },
  perform: async (task, { agent, modelsFor }) => {
    const { input } = task;
    const request = await FollowUpServices.editRequest(task, agent);
    const context = { models: modelsFor(input.model), task };

    // INVARIANT: `consider` admits a task that follows up on nothing only with a canvas, project or
    // video, which `editRequest` returns, so only a follow-up can have nothing to edit.
    if (!request) {
      throw new Error(
        `The task it follows up on has no ${PROJECT_FILE} or video to edit, or the platform left it out of the ` +
          `follow-up for passing its ${MAX_RECAP_FILE_BYTES / 1024 ** 3} GB limit, so attach the file to edit again`,
      );
    }

    switch (request.kind) {
      case "project":
        return explainerOutput(
          await EditingServices.editProject(request.file, input, context),
        );

      case "studio":
        return videoOutput(request.source, input, context);

      default: {
        const unhandled: never = request;

        throw new Error(`Unhandled edit request: ${JSON.stringify(unhandled)}`);
      }
    }
  },
});

const videoOutput = async (
  source: EditSource,
  input: EditInput,
  context: EditContext,
): Promise<TaskOutput> => {
  const { storyboard, captions, quality } = await StudioServices.editVideo(
    source,
    input,
    context,
  );

  return [
    artifact(storyboard, {
      name: STORYBOARD_ARTIFACT,
      mimeType: "text/markdown",
    }),
    ...(captions === undefined
      ? []
      : [
          artifact(captions, {
            name: "captions.srt",
            mimeType: "application/x-subrip",
          }),
        ]),
    json(quality, "qc.json"),
  ];
};
