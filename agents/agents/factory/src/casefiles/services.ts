import { MarkdownPromptRenderer } from "@4arch/strompt";
import type { Agent, IncomingTask } from "@agentjam/sdk";
import type { LanguageModel } from "ai";
import type { IncidentRecord } from "../incidents/types.js";
import { describeIncident } from "../incidents/utils.js";
import { InvestigationServices } from "../investigation/services.js";
import type { Evidence } from "../investigation/types.js";
import { LogServices } from "../logs/services.js";
import type { LogChoice } from "../logs/types.js";
import { PlaybookServices } from "../playbooks/services.js";
import { CasefileCommands } from "./commands.js";

class Services {
  public async keep(incident: IncidentRecord, evidence: Evidence | undefined) {
    if (evidence === undefined) {
      return;
    }

    try {
      await CasefileCommands.save(incident._id, incident.principal, evidence);
    } catch (error) {
      console.error("Failed to keep an incident's investigation", error);
    }
  }

  public async load(incident: IncidentRecord): Promise<Evidence | undefined> {
    const casefile = await CasefileCommands.find(incident._id);

    if (casefile === null) {
      return undefined;
    }

    const { summary, rootCause, hypotheses, forced, reviewed, archiveId } =
      casefile;

    return {
      summary,
      rootCause,
      hypotheses: hypotheses.map(({ query, ...hypothesis }) => ({
        ...hypothesis,
        query: query ?? null,
      })),
      forced,
      reviewed,
      archive:
        archiveId === undefined
          ? undefined
          : await CasefileCommands.readArchive(archiveId),
    };
  }

  public async investigationOf(
    model: LanguageModel,
    task: IncomingTask,
    agent: Agent,
    incident: IncidentRecord,
    logs: LogChoice | undefined,
  ): Promise<Evidence | undefined> {
    const stored = await this.load(incident);

    if (stored !== undefined) {
      return stored;
    }

    const evidence = await InvestigationServices.gatherEvidence(
      model,
      task,
      { logs: LogServices.delegatedAdapters(agent, task, logs) },
      this.problem(incident),
      {
        incident: incident._id.toString(),
        skills: await PlaybookServices.forInvestigation(),
      },
    );

    await this.keep(incident, evidence);

    return evidence;
  }

  private problem(incident: IncidentRecord) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("incident", (section) => {
      section
        .subsection("Summary", (subsection) => {
          subsection.text(describeIncident(incident));
        })
        .subsection("Times", (subsection) => {
          subsection
            .text(`First reported: ${incident.createdAt.toISOString()}`)
            .text(`Last updated: ${incident.updatedAt.toISOString()}`);
        });
    });

    return renderer.render();
  }
}

export const CasefileServices = new Services();
