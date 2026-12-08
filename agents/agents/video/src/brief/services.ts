import { MarkdownPromptRenderer } from "@4arch/strompt";
import { computeUsageCostCents } from "@agentjam/lib-costs";
import { objectFromText } from "@agentjam/lib-harness";
import type { ObjectOutput } from "@agentjam/lib-models";
import { generateText, Output, type ModelMessage, type UserContent } from "ai";
import { z } from "zod";
import type { EditContext, SourceFootage } from "../editing/types.js";
import { PDF_MIME_TYPE } from "../guidance/constants.js";
import type { GuidanceDocument } from "../guidance/types.js";
import type { PromptSection } from "../style/types.js";
import { MAX_BRIEF_DRAFTS } from "./constants.js";
import {
  amendmentSchema,
  briefSchema,
  type Amendment,
  type Brief,
  type Ledger,
} from "./types.js";
import { ledgerLines, themeLines } from "./utils.js";

class Services {
  public read(
    instructions: string,
    documents: GuidanceDocument[],
    footage: SourceFootage["kind"],
    context: EditContext,
  ): Promise<Brief> {
    return this.drafted(
      briefSchema,
      this.prompt(instructions, documents, footage),
      this.instructions(context.models.objectOutput, false),
      context,
    );
  }

  public amend(
    ledger: Ledger,
    said: string,
    question: string | undefined,
    documents: GuidanceDocument[],
    footage: SourceFootage["kind"],
    context: EditContext,
  ): Promise<Amendment> {
    return this.drafted(
      amendmentSchema,
      this.amendPrompt(ledger, said, question, documents, footage),
      this.instructions(context.models.objectOutput, true),
      context,
    );
  }

  private async drafted<Value>(
    schema: z.ZodType<Value>,
    prompt: UserContent,
    instructions: string,
    { models, task }: EditContext,
  ): Promise<Value> {
    const messages: ModelMessage[] = [{ role: "user", content: prompt }];

    for (let draft = 1; ; draft++) {
      const result = await generateText({
        model: models.script,
        instructions,
        messages,
        output:
          models.objectOutput === "structured"
            ? Output.object({ schema })
            : Output.text(),
        abortSignal: task.signal,
        onStepEnd: (step) =>
          task.incrementCost(computeUsageCostCents(models.script, step.usage)),
      });

      const { value, issues } =
        typeof result.output === "string"
          ? objectFromText(schema, result.output, "brief")
          : { value: result.output, issues: [] };

      if (value !== undefined) return value;

      if (draft === MAX_BRIEF_DRAFTS) {
        throw new Error(
          `The brief couldn't be read after ${MAX_BRIEF_DRAFTS} drafts: ${issues.join("; ")}`,
        );
      }

      messages.push(...result.response.messages, {
        role: "user",
        content: this.revision(issues),
      });
    }
  }

  private format(objectOutput: ObjectOutput, schema: z.ZodType) {
    switch (objectOutput) {
      case "structured":
        return "Return the brief in the structured output, whose field descriptions say what each field means.";

      case "json":
        return (
          "Reply with only the brief, as one JSON object with no other text, matching this JSON schema, whose " +
          `descriptions say what each field means: ${JSON.stringify(z.toJSONSchema(schema))}`
        );

      default: {
        const unhandled: never = objectOutput;
        throw new Error(`Unhandled plan output: ${String(unhandled)}`);
      }
    }
  }

  private instructions(objectOutput: ObjectOutput, amending: boolean) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("task", (taskSection) => {
      taskSection.subsection("Introduction", (subsection) => {
        if (amending) {
          subsection
            .text(
              "A requester is having a video edited. The editor is held to a list of directions read from what " +
                "they asked for, one direction at a time. They now say more: a request to change the edit, or " +
                "their answer to a question the editor asked. Read what they now say into a brief of what it " +
                "changes: the directions it adds, the earlier directions it withdraws, and any change to the look.",
            )
            .text(
              "You have not seen the video. Read only what is written, and add nothing the requester didn't ask " +
                'for. When they only approve, such as "looks good, go ahead", the brief is empty.',
            );

          return;
        }

        subsection
          .text(
            "A requester sent a video to be edited, with instructions and perhaps documents: a brief, a script, " +
              "notes. An editor will be held to everything they ask, one direction at a time, so read all of it " +
              "into a brief: the look they ask for, the words the speaker says, and every direction.",
          )
          .text(
            "You have not seen the video. Read only what is written, and add nothing the requester didn't ask " +
              "for. With no documents, the brief holds only what the instructions ask.",
          );
      });

      if (amending) {
        taskSection.subsection("What Changes", (subsection) => {
          subsection.unorderedList("Hold to these", (rules) => {
            rules
              .bullet(
                "Add a direction for each thing the requester now asks to be shown or done. Leave out what an earlier direction already asks",
              )
              .bullet(
                "Retire an earlier direction, by its id, when they withdraw it or ask for something else in its " +
                  "place, and add a direction for what replaces it",
              )
              .bullet(
                "A request to do an earlier direction differently, such as a bigger title or another colour for " +
                  "it, retires nothing. Add a direction for the change, anchored where the earlier one applies",
              )
              .bullet(
                "The theme holds only a colour, a font, a pace or a tone they now ask for, which replaces the earlier one",
              )
              .bullet(
                "The lines stay empty unless they send new words for the speaker",
              );
          });
        });
      }

      taskSection
        .subsection("Finding Directions", (subsection) => {
          subsection
            .text(
              "A direction is any text that says what to show or do, rather than what the speaker says. Requesters " +
                "write them in many ways, and no one form is expected.",
            )
            .text(
              "A document that explains how something is built, such as source code or notes on an interface's " +
                "components, is material to build from, not a list of directions. Only what the requester asks " +
                "the video to show is a direction.",
            )
            .unorderedList("Directions are found", (forms) => {
              forms
                .bullet(
                  "Between spoken lines in brackets, parentheses, italics, capitals or after a label such as VISUAL or B-ROLL",
                )
                .bullet(
                  "In the second column of a two-column script, beside the words they go with",
                )
                .bullet("As margin notes, comments or footnotes on a script")
                .bullet(
                  'As a list of notes with times, such as "0:12 logo flies in"',
                )
                .bullet(
                  'As prose in a brief or in the instructions, such as "keep it fast and put captions on"',
                );
            })
            .unorderedList("For each one", (rules) => {
              rules
                .bullet(
                  "Copy the requester's words exactly, without tidying or shortening them",
                )
                .bullet(
                  "Split text that asks for separate things at separate moments into one direction each, and keep " +
                    "together everything that happens in one moment",
                )
                .bullet(
                  "Write the check as what a viewer would see: what appears, where it sits relative to the speaker " +
                    "or the frame, how many things are on screen together, and how it arrives when the requester says",
                )
                .bullet(
                  "List the on-screen text only when the requester gives the words to show. Text that must all be " +
                    "visible at the same moment, such as every word of a title or every item of a list that builds " +
                    "up and stays, is together; text that replaces what came before it is not",
                )
                .bullet(
                  "A request about the whole video, such as its colours, captions, pace, length or sound, is a " +
                    "direction too, anchored to the whole video",
                );
            });
        })
        .subsection("Anchoring Directions", (subsection) => {
          subsection.unorderedList(
            "A direction applies at one of three places",
            (anchors) => {
              anchors
                .bullet(
                  "phrase: while particular words are said. Quote those spoken words exactly, three to eight of them " +
                    "where the script allows: the words a bracketed note sits inside or right beside, the words in " +
                    'the same row of a two-column script, or the words the requester names, such as "when I say ..."',
                )
                .bullet(
                  "time: at times the requester gives, in seconds of the video they sent",
                )
                .bullet(
                  "video: throughout, or wherever the editor judges best when the requester names no moment",
                );
            },
          );
        })
        .subsection("Theme", (subsection) => {
          subsection.unorderedList(
            "The theme holds only what the requester states",
            (rules) => {
              rules
                .bullet(
                  "Each colour with its role, as hex, converting a named colour when its value is certain",
                )
                .bullet(
                  "Each font with whether it is for headlines or for everything else",
                )
                .bullet(
                  "The pace and the tone in their words, or null when they give none",
                );
            },
          );
        })
        .subsection("Spoken Lines", (subsection) => {
          subsection.text(
            "When a document holds what the speaker says, list those words one sentence per line, in order, with " +
              "the directions taken out. Leave the lines empty when no document holds the speaker's words.",
          );
        })
        .subsection("Output", (subsection) => {
          subsection.text(
            this.format(objectOutput, amending ? amendmentSchema : briefSchema),
          );
        });
    });

    return renderer.render();
  }

  private amendPrompt(
    ledger: Ledger,
    said: string,
    question: string | undefined,
    documents: GuidanceDocument[],
    footage: SourceFootage["kind"],
  ): UserContent {
    const renderer = new MarkdownPromptRenderer();
    const rows = ledgerLines(ledger);
    const theme = themeLines(ledger.theme);

    renderer.section("request", (requestSection) => {
      requestSection
        .subsection("Earlier Directions", (subsection) => {
          if (rows.length === 0) {
            subsection.text("The edit has no directions yet.");

            return;
          }

          subsection.unorderedList(
            "The edit is held to these, each led by its id",
            (list) => {
              rows.forEach((line) => list.bullet(line));
            },
          );
        })
        .subsection("Earlier Theme", (subsection) => {
          if (theme.length === 0) {
            subsection.text(
              "The requester has asked for no colours, fonts, pace or tone.",
            );

            return;
          }

          subsection.unorderedList("The requester asked for", (list) => {
            theme.forEach((line) => list.bullet(line));
          });
        });

      if (question !== undefined) {
        requestSection.subsection("Question", (subsection) => {
          subsection.text(`The editor asked the requester: ${question}`);
        });
      }

      requestSection
        .subsection(
          question === undefined ? "New Request" : "Reply",
          (subsection) => {
            subsection.text(said);
          },
        )
        .subsection("Documents", (subsection) => {
          subsection.text(
            documents.length === 0
              ? "The requester attached no new documents."
              : `The requester attached ${documents.map(({ name }) => name).join(", ")}, which follow.`,
          );
        });

      if (footage === "canvas") this.addCanvasNote(requestSection);
    });

    return [
      { type: "text", text: renderer.render() },
      ...this.documentParts(documents),
    ];
  }

  private prompt(
    instructions: string,
    documents: GuidanceDocument[],
    footage: SourceFootage["kind"],
  ): UserContent {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("request", (requestSection) => {
      requestSection
        .subsection("Instructions", (subsection) => {
          subsection.text(instructions);
        })
        .subsection("Documents", (subsection) => {
          subsection.text(
            documents.length === 0
              ? "The requester attached no documents."
              : `The requester attached ${documents.map(({ name }) => name).join(", ")}, which follow.`,
          );
        });

      if (footage === "canvas") this.addCanvasNote(requestSection);
    });

    return [
      { type: "text", text: renderer.render() },
      ...this.documentParts(documents),
    ];
  }

  private addCanvasNote(section: PromptSection) {
    section.subsection("Canvas", (subsection) => {
      subsection.text(
        "There is no footage: the video is made from nothing on a blank canvas, and no one speaks in it. " +
          "Anchor each direction to a time or to the whole video, never to a phrase, and leave the spoken " +
          "lines empty.",
      );
    });
  }

  private documentParts(documents: GuidanceDocument[]) {
    return documents.map((document) =>
      document.kind === "pdf"
        ? {
            type: "file" as const,
            data: document.data,
            mediaType: PDF_MIME_TYPE,
            filename: document.name,
          }
        : {
            type: "text" as const,
            text: `Document ${document.name}:\n${document.text}`,
          },
    );
  }

  private revision(issues: string[]) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("revision", (revisionSection) => {
      revisionSection.subsection("Problems", (subsection) => {
        subsection.unorderedList(
          "The brief couldn't be read. Write it again in full, fixing",
          (list) => {
            issues.forEach((issue) => list.bullet(issue));
          },
        );
      });
    });

    return renderer.render();
  }
}

export const BriefServices = new Services();
