import { MarkdownPromptRenderer } from "@4arch/strompt";
import { UploadServices } from "@agentjam/lib-harness";
import { ResearchServices } from "../research/services.js";
import type { AccountBrief, BriefContext, BriefRequest } from "./types.js";

class Services {
  public async brief(
    request: BriefRequest,
    { agent, task }: BriefContext,
  ): Promise<AccountBrief> {
    const { company, companyUrl, model } = request;

    const brief = await task.step(
      `Researching ${company}`,
      async () =>
        ResearchServices.research(agent, this.researchRequest(request), {
          model,
          signal: task.signal,
          attachments: await UploadServices.chainFiles(task, agent),
        }),
      { done: `Researched ${company}` },
    );

    return { company, companyUrl: companyUrl ?? null, brief };
  }

  private researchRequest({ company, companyUrl, offer }: BriefRequest) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("account brief", (briefSection) => {
      briefSection
        .subsection("Request", (subsection) => {
          subsection.text(
            `Write an account brief on ${company}${companyUrl ? ` (${companyUrl})` : ""} for a seller ` +
              "preparing a first conversation with the company. Read its own website first, then search for what others report about it.",
          );
        })
        .subsection("Sections", (subsection) => {
          subsection.orderedList(
            "Write the brief in Markdown, with these sections in this order",
            (sections) => {
              sections
                .bullet(
                  "Company: what it sells, to whom, and how it makes money, in a few sentences",
                )
                .bullet(
                  "Size and stage: headcount, funding, locations and ownership, each with the date it was true",
                )
                .bullet(
                  "Recent signals: what changed in the last twelve months, such as funding, hiring, launches, " +
                    "leadership changes, layoffs and acquisitions, newest first, each with its date and source URL",
                )
                .bullet(
                  "Priorities: what the company appears to be working toward, and the evidence for each",
                )
                .bullet(
                  "People: the roles that would own a purchase like the one being offered, and the name and " +
                    "title of whoever holds each role only when a public source names them",
                )
                .bullet(
                  offer
                    ? "Fit: where the offer below meets the company's situation, where it doesn't, and one angle for a first conversation that the evidence supports"
                    : "Angles: two or three reasons a seller could open a conversation, each tied to a signal above",
                )
                .bullet(
                  "Unknowns: what a seller would want to know that couldn't be found",
                );
            },
          );
        });

      if (offer) {
        briefSection.subsection("Offer", (subsection) => {
          subsection.text(offer);
        });
      }

      briefSection.subsection("Rules", (subsection) => {
        subsection.unorderedList("Hold the brief to these rules", (rules) => {
          rules
            .bullet(
              "Give the source URL of every fact, and its date when the source has one",
            )
            .bullet(
              'Write "not found" where a section has no evidence, and never fill one with a guess',
            )
            .bullet(
              "Keep it to what fits on one page, since it is read just before a conversation",
            )
            .bullet(
              "Leave out personal details about people beyond their name, role and public professional history",
            );
        });
      });
    });

    return renderer.render();
  }
}

export const BriefServices = new Services();
