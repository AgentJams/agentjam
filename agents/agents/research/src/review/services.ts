import { MarkdownPromptRenderer } from "@4arch/strompt";
import {
  outputNote,
  REVIEW_NOUN,
  reviewSchema,
  ReviewServices,
  type LedgerRow,
  type Review,
} from "@agentjam/lib-harness";
import { ModelServices, type ObjectOutput } from "@agentjam/lib-models";
import { truncate } from "@agentjam/lib-utils";
import { MAX_PREVIOUS_BRIEF_CHARS } from "../digests/constants.js";
import type { PreviousBrief } from "../digests/types.js";
import { dayOf } from "../digests/utils.js";
import type { ResearchContext } from "../research/types.js";
import { MAX_REVIEW_DRAFTS, MAX_REVIEWED_REPORT_CHARS } from "./constants.js";

class Services {
  public judge(
    report: string,
    rows: LedgerRow[],
    { model, task, clock }: ResearchContext,
    previous?: PreviousBrief,
  ): Promise<Review> {
    // WARNING: `report` must be the output of `res cite render`, whose footnotes quote each source,
    // since the reviewer judges each claim by what it quotes, and `rows` mustn't be empty.
    const output = ModelServices.objectOutput(model);

    return ReviewServices.review({
      model,
      output,
      instructions: this.instructions(previous !== undefined, output),
      evidence: this.evidence(report, rows, previous),
      rows,
      maxDrafts: MAX_REVIEW_DRAFTS,
      signal: task.signal,
      task,
      clock,
    });
  }

  private instructions(digest: boolean, output: ObjectOutput) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("task", (taskSection) => {
      taskSection
        .subsection("Introduction", (subsection) => {
          subsection
            .text(
              "A requester asked for a research report, and their request was split into sub-questions. You check " +
                "the finished report against those sub-questions before it goes back to them. You did not write " +
                "the report and know nothing of how it was researched.",
            )
            .text(
              "You are shown the sub-questions and the report. Each citation in the report is a footnote, and " +
                "each footnote quotes its source word for word: code has already checked that every quoted " +
                "passage is in the source it names. Whether the passage supports the claim it is attached to is " +
                "yours to judge. Judge only from the report and its footnotes, never from what you know yourself.",
            );
        })
        .subsection("Judging A Sub-question", (subsection) => {
          subsection
            .text(
              "For each sub-question, first say what the report says of it and what its footnotes quote, then decide.",
            )
            .unorderedList("It fails as unanswered when", (rules) => {
              rules
                .bullet(
                  "The report doesn't address it, or answers a different or narrower question than it asks",
                )
                .bullet(
                  "The report says the answer couldn't be established. That is honest, and it is still unanswered",
                )
                .bullet(
                  "The answer is too vague to act on where the question asks for a figure, a date, a name or a comparison",
                );
            })
            .unorderedList("It fails as unsupported when", (rules) => {
              rules
                .bullet("A claim the answer rests on carries no citation")
                .bullet(
                  "A claim carries the mark [citation not verified], which is put where a citation didn't stand",
                )
                .bullet(
                  "The quoted passage doesn't say what the claim says: a different figure, period, place or subject, " +
                    "a weaker statement stretched into a stronger one, or a passage that is merely on the same topic",
                )
                .bullet(
                  "The report draws one firm conclusion where the passages it quotes disagree, without saying so",
                );
            })
            .unorderedList("Hold to these", (rules) => {
              rules
                .bullet(
                  "Common knowledge and the report's own reasoning from cited facts need no citation. A figure, a " +
                    "date, a quotation, a ranking or a claim about what someone did or said always does",
                )
                .bullet(
                  "Don't fail a sub-question for style, length or structure. Those go in the remarks",
                )
                .bullet(
                  "Don't pass a sub-question because the report sounds confident. Read the footnote",
                );
            })
            .text(
              "Start a failing row's note with Unanswered: or Unsupported:, then say which claim or which gap, " +
                "and what would fix it, concretely enough to act on.",
            );
        })
        .subsection("Remarks", (subsection) => {
          subsection.text(
            "After the sub-questions, note what else is wrong with the report, the worst first, and nothing when " +
              "nothing is: a contradiction between two sections, a calculation that doesn't follow from the " +
              "figures cited, a conclusion the body doesn't carry, a table whose numbers differ from the text. Mark " +
              "one as broken only when the requester would call it a mistake.",
          );
        })
        .subsection("Output", (subsection) => {
          subsection.text(outputNote(output, reviewSchema, REVIEW_NOUN));
        });

      if (digest) {
        taskSection.subsection("Digest", (subsection) => {
          subsection
            .text(
              "This report is a digest: one of a series, which reports only what changed since the previous " +
                "brief. You are shown that brief too. Where this differs from the rules above, it wins.",
            )
            .unorderedList("So", (rules) => {
              rules
                .bullet(
                  "A sub-question is answered when the report says what changed on it since the previous brief, " +
                    "or says that nothing did and what was looked at to find out. That isn't an answer that " +
                    "couldn't be established, and it needs no citation",
                )
                .bullet(
                  "A sub-question fails as unanswered when what the report says of it only repeats the previous brief",
                )
                .bullet(
                  "Note in the remarks, as broken, each item the report presents as new that the previous brief " +
                    "already reported, naming where the brief said it",
                );
            });
        });
      }
    });

    return renderer.render();
  }

  private evidence(
    report: string,
    rows: LedgerRow[],
    previous?: PreviousBrief,
  ) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("evidence", (evidenceSection) => {
      evidenceSection
        .subsection("Sub-questions", (subsection) => {
          subsection.unorderedList(
            "Give one verdict for each of these",
            (list) => {
              rows.forEach(({ id, text }) => list.bullet(`${id}: ${text}`));
            },
          );
        })
        .subsection("Report", (subsection) => {
          subsection.text(truncate(report, MAX_REVIEWED_REPORT_CHARS));
        });

      if (previous !== undefined) {
        evidenceSection.subsection("Previous Brief", (subsection) => {
          subsection
            .text(
              `The brief of ${dayOf(previous.at)}, which this report follows:`,
            )
            .text(truncate(previous.text, MAX_PREVIOUS_BRIEF_CHARS));
        });
      }
    });

    return renderer.render();
  }
}

export const ReviewerServices = new Services();
