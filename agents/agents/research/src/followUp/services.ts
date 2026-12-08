import { MarkdownPromptRenderer } from "@4arch/strompt";
import {
  amendRows,
  DraftServices,
  ledgerLines,
  outputNote,
  type LedgerRow,
} from "@agentjam/lib-harness";
import { ModelServices, type ObjectOutput } from "@agentjam/lib-models";
import type { ResearchContext } from "../research/types.js";
import { AMENDMENT_NOUN, MAX_AMENDMENT_DRAFTS } from "./constants.js";
import { amendmentSchema } from "./types.js";
import { amendmentProblems } from "./utils.js";

class Services {
  public async amended(
    rows: LedgerRow[],
    { task, model, clock }: ResearchContext,
    request = task.text,
  ): Promise<LedgerRow[]> {
    const output = ModelServices.objectOutput(model);

    const amendment = await DraftServices.object({
      model,
      output,
      schema: amendmentSchema,
      noun: AMENDMENT_NOUN,
      instructions: this.instructions(output),
      prompt: this.prompt(rows, request),
      maxDrafts: MAX_AMENDMENT_DRAFTS,
      problems: (value) => amendmentProblems(value, rows),
      signal: task.signal,
      task,
      clock,
    });

    return amendRows(rows, amendment);
  }

  private instructions(output: ObjectOutput) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("task", (taskSection) => {
      taskSection
        .subsection("Introduction", (subsection) => {
          subsection.text(
            "A requester received a research report and has sent a follow-up to it. The research is tracked in " +
              "a ledger: one row per sub-question the report must answer, each with whether a reviewer found it " +
              "answered. You decide how the follow-up changes the ledger, so the research goes on from where it " +
              "stopped instead of starting over.",
          );
        })
        .subsection("Amending", (subsection) => {
          subsection.unorderedList("Hold to these", (rules) => {
            rules
              .bullet(
                "Add a sub-question for each thing the follow-up asks that no row covers, in the requester's own terms",
              )
              .bullet(
                "Retire a row only when the follow-up withdraws it or replaces it with a different question. A row " +
                  "the follow-up doesn't mention stays",
              )
              .bullet(
                "When the follow-up narrows or corrects a row, retire it and add the corrected question, since a " +
                  "row's wording is what the report is reviewed against",
              )
              .bullet(
                "A follow-up that only changes how the report reads, such as its length, order or format, adds and " +
                  "retires nothing",
              )
              .bullet(
                "A row marked fail or open stays as it is: the research returns to it without being asked twice",
              );
          });
        })
        .subsection("Output", (subsection) => {
          subsection.text(outputNote(output, amendmentSchema, AMENDMENT_NOUN));
        });
    });

    return renderer.render();
  }

  private prompt(rows: LedgerRow[], followUp: string) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("follow-up", (followUpSection) => {
      followUpSection
        .subsection("Ledger", (subsection) => {
          subsection.unorderedList("The earlier research's rows", (list) => {
            ledgerLines(rows).forEach((line) => list.bullet(line));
          });
        })
        .subsection("Request", (subsection) => {
          subsection
            .text("The requester's follow-up, in their own words:")
            .text(followUp);
        });
    });

    return renderer.render();
  }
}

export const FollowUpServices = new Services();
