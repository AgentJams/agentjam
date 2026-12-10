import { MarkdownPromptRenderer } from "@4arch/strompt";
import { computeUsageCostCents } from "@agentjam/lib-costs";
import { type Clock } from "@agentjam/lib-harness";
import type { ObjectOutput } from "@agentjam/lib-models";
import { generateText, Output, type ModelMessage, type UserContent } from "ai";
import { z } from "zod";
import type { LedgerRow } from "../brief/types.js";
import type { EditContext } from "../editing/types.js";
import type { Workspace } from "../sandbox/types.js";
import { ReviewCommands } from "./commands.js";
import { MAX_REVIEW_DRAFTS } from "./constants.js";
import {
  reviewSchema,
  type Review,
  type ReviewRequest,
  type StripImage,
} from "./types.js";
import {
  measurementLines,
  missingVerdicts,
  planStrips,
  reviewFromText,
  rowLine,
  toReview,
  transcriptLines,
} from "./utils.js";

class Services {
  /**
   * Reviews a finished edit blind: a model that knows nothing of how the edit was made is shown
   * each direction in the requester's own words beside a strip of the finished video's frames across
   * the direction's moment, with what code measured of the video, and says of each direction whether
   * the video does it. It then notes what else looks wrong.
   *
   * Precondition: `vid assemble` has written the finished video, and `request.rows` isn't empty.
   *
   * Postcondition: every model call has been billed to the context's task and added to the clock's spend.
   *
   * @param request The rows to judge, the shots in the video, and the video's measurements.
   * @param workspace The task's workspace, where the strips are made.
   * @param context The models and task to review with.
   * @param clock The edit's clock, which the review's cost is added to.
   * @return A finding for every row, and what else looks wrong, the worst first.
   * @throws {Error} If no frames could be read, or the model returns no valid review in `MAX_REVIEW_DRAFTS` drafts.
   */
  public async review(
    request: ReviewRequest,
    workspace: Workspace,
    { models, task }: EditContext,
    clock: Clock,
  ): Promise<Review> {
    const { rows, shots, video } = request;

    const strips = await ReviewCommands.strips(
      workspace,
      planStrips(rows, shots, video.durationSeconds, video.clips),
      task.signal,
    );

    if (strips.every(({ image }) => image === undefined))
      throw new Error("No frames of the finished video could be read");

    const messages: ModelMessage[] = [
      { role: "user", content: this.prompt(request, strips) },
    ];

    for (let draft = 1; ; draft++) {
      const result = await generateText({
        model: models.review,
        instructions: this.instructions(models.objectOutput),
        messages,
        output:
          models.objectOutput === "structured"
            ? Output.object({ schema: reviewSchema })
            : Output.text(),
        abortSignal: task.signal,
        onStepEnd: (step) => {
          const costCents = computeUsageCostCents(models.review, step.usage);

          task.incrementCost(costCents);
          clock.spentCents += costCents;
        },
      });

      const { value, issues } =
        typeof result.output === "string"
          ? reviewFromText(result.output)
          : { value: result.output, issues: [] };

      const problems = value ? missingVerdicts(value, rows) : issues;

      if (value && problems.length === 0) return toReview(value, rows);

      if (draft === MAX_REVIEW_DRAFTS) {
        throw new Error(
          `The review couldn't be read after ${MAX_REVIEW_DRAFTS} drafts: ${problems.join("; ")}`,
        );
      }

      messages.push(...result.response.messages, {
        role: "user",
        content: this.revision(problems),
      });
    }
  }

  private format(objectOutput: ObjectOutput) {
    switch (objectOutput) {
      case "structured":
        return "Return the review in the structured output, whose field descriptions say what each field means.";

      case "json":
        return (
          "Reply with only the review, as one JSON object with no other text, matching this JSON schema, whose " +
          `descriptions say what each field means: ${JSON.stringify(z.toJSONSchema(reviewSchema))}`
        );

      default: {
        const unhandled: never = objectOutput;
        throw new Error(`Unhandled plan output: ${String(unhandled)}`);
      }
    }
  }

  private instructions(objectOutput: ObjectOutput) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("task", (taskSection) => {
      taskSection
        .subsection("Introduction", (subsection) => {
          subsection
            .text(
              "A requester sent footage of someone speaking and asked for it to be edited, giving directions for " +
                "what the edit must show. You check the finished video against those directions before it goes " +
                "back to them. You did not make the edit and know nothing of how it was made.",
            )
            .text(
              "You are shown strips of the finished video: sheets of its frames in time order, each frame under " +
                "the second of the video it was taken at. Before each strip are the directions to judge from it, " +
                "each in the requester's own words. Judge only what the frames show and what was measured.",
            )
            .text(
              "An edit may be delivered as clips cut from the video, each in its own shape, in place of the video. " +
                "Then the strips are of the clips, each frame under the second of its clip, and a direction is met " +
                "only when a clip shows it.",
            );
        })
        .subsection("Judging A Direction", (subsection) => {
          subsection
            .text(
              "For each direction, first say what its frames show at its moment, then decide. It passes only " +
                "when what it asks for can be seen. The requester will look for exactly what they wrote, so a " +
                "near miss fails.",
            )
            .unorderedList("Hold to these", (rules) => {
              rules
                .bullet(
                  "Text must read as the requester gave it, word for word. Its capitals may differ unless they asked for them",
                )
                .bullet(
                  "Text that must all be on screen in the same frame is met only by a frame that shows every word " +
                    "of it. Words or pieces shown a few at a time, each replacing the last, fail",
                )
                .bullet(
                  "Something asked for behind the speaker is met only when the speaker's head or body covers part " +
                    "of it. Drawn over them, or beside them without overlap, fails",
                )
                .bullet(
                  "A position, a count, a colour or a size the requester named must be the one seen",
                )
                .bullet(
                  "A way of arriving, such as one word at a time, is met when successive frames show it building. " +
                    "When the frames can't show how something moved, judge what they can show and don't fail it for the rest",
                )
                .bullet(
                  "A direction about the cut, the length, the sound or a captions file is judged from the " +
                    "measurements and the transcript, since frames can't show it",
                )
                .bullet(
                  "Text that reads as a placeholder, such as a starter's sample heading, never meets a direction",
                )
                .bullet(
                  "Don't fail a direction for taste. If what was asked for is there and can be read, it passes",
                );
            })
            .text(
              "For a fail, say what is missing or wrong and what would fix it, concretely enough to act on: " +
                "which words, where on screen, at which second.",
            );
        })
        .subsection("Craft", (subsection) => {
          subsection
            .text(
              "After the directions, note what else looks wrong in any frame, the worst first, and nothing when " +
                "nothing does. Mark it broken when a viewer would call it a mistake.",
            )
            .unorderedList("Broken", (list) => {
              list
                .bullet("Text or a panel across the speaker's face")
                .bullet(
                  "Text that can't be read: too small, too faint against what is behind it, or cut off by the frame or by another element",
                )
                .bullet(
                  "Elements that overlap by accident, or a graphic that plainly isn't finished",
                )
                .bullet("A blank or black frame where the video should be")
                .bullet("Placeholder text left on screen");
            })
            .unorderedList("Taste, so not broken", (list) => {
              list
                .bullet(
                  "A layout, a colour or a size you would have chosen differently",
                )
                .bullet("A stretch of the speaker with no graphics");
            });
        })
        .subsection("Output", (subsection) => {
          subsection.text(this.format(objectOutput));
        });
    });

    return renderer.render();
  }

  private prompt(
    { rows, video }: ReviewRequest,
    strips: StripImage[],
  ): UserContent {
    const renderer = new MarkdownPromptRenderer();
    const transcript = transcriptLines(video.words);

    renderer.section("video", (videoSection) => {
      videoSection
        .subsection("Measurements", (subsection) => {
          subsection.unorderedList(
            "Code measured the finished video",
            (list) => {
              measurementLines(video).forEach((line) => list.bullet(line));
            },
          );
        })
        .subsection("Design Tokens", (subsection) => {
          subsection.documents(
            "A code check held every graphic to these colours and fonts, with black and white besides",
            "TOKENS",
            "css",
            (list) => {
              list.document(video.tokens || "(none)");
            },
          );
        })
        .subsection("Transcript", (subsection) => {
          if (transcript.length === 0) {
            subsection.text("Nothing is said in the video.");

            return;
          }

          subsection.unorderedList(
            "What is said in the finished video, each line led by its second",
            (list) => {
              transcript.forEach((line) => list.bullet(line));
            },
          );
        })
        .subsection("Directions", (subsection) => {
          subsection.text(
            `Judge every one of these directions: ${rows.map(({ id }) => id).join(", ")}. Each is given below, before ` +
              "the strip that shows its moment.",
          );
        });
    });

    return [
      { type: "text", text: renderer.render() },
      ...strips.flatMap(({ strip, image }) => [
        {
          type: "text" as const,
          text: this.stripNote(
            { strip, image },
            rows.filter(({ id }) => strip.rows.includes(id)),
          ),
        },
        ...(image
          ? [{ type: "file" as const, data: image, mediaType: "image/jpeg" }]
          : []),
      ]),
    ];
  }

  private stripNote({ strip, image }: StripImage, rows: LedgerRow[]) {
    const renderer = new MarkdownPromptRenderer();
    const { start, end } = strip.span;

    const clipTitle = strip.clip === null ? "" : `Of Clip ${strip.clip} `;

    renderer.section("strip", (stripSection) => {
      stripSection.subsection(
        `Frames ${clipTitle}From ${start.toFixed(1)}s To ${end.toFixed(1)}s`,
        (subsection) => {
          if (image === undefined)
            subsection.text(
              "This strip couldn't be made, so judge its directions from the other strips.",
            );

          if (rows.length === 0) {
            subsection.text(
              `No direction is judged from this strip alone. It shows the whole ${strip.clip === null ? "video" : "clip"}, for the craft notes.`,
            );

            return;
          }

          subsection.unorderedList(
            "Judge these directions from the frames that follow",
            (list) => {
              rows.forEach((row) => list.bullet(rowLine(row)));
            },
          );
        },
      );
    });

    return renderer.render();
  }

  private revision(problems: string[]) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("revision", (revisionSection) => {
      revisionSection.subsection("Problems", (subsection) => {
        subsection.unorderedList(
          "The review couldn't be read. Write it again in full, fixing",
          (list) => {
            problems.forEach((problem) => list.bullet(problem));
          },
        );
      });
    });

    return renderer.render();
  }
}

export const ReviewServices = new Services();
