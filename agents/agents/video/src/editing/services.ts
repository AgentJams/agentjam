import { MarkdownPromptRenderer } from "@4arch/strompt";
import { computeUsageCostCents } from "@agentjam/lib-costs";
import { artifact, type Attachment } from "@agentjam/sdk";
import { generateText, Output } from "ai";
import { CheckpointServices } from "../checkpoint/services.js";
import type { ChangeDecision } from "../checkpoint/types.js";
import { asksAt } from "../checkpoint/utils.js";
import { ExplainerServices } from "../explainer/services.js";
import type { Explainer } from "../explainer/types.js";
import type { EditInput } from "../followUp/types.js";
import { NarrationServices } from "../narration/services.js";
import { projectSchema, type StyledProduction } from "../production/types.js";
import { fromProject } from "../production/utils.js";
import { STYLE_IDS } from "../style/constants.js";
import {
  projectChangesSchema,
  type EditContext,
  type ProjectChanges,
} from "./types.js";
import {
  parseJson,
  projectChangesMarkdown,
  toProductionChanges,
} from "./utils.js";

class Services {
  /**
   * Remakes a video from the project file the agent delivered with it, changed as the requester
   * instructs. A model reads the instructions into changes to the script, the style and individual
   * scenes, which the requester can approve at the "edit" checkpoint, and the explainer pipeline
   * then redoes only what the changes touch.
   *
   * Precondition: `ExplainerServices.isConfigured()` is true.
   *
   * Postcondition: every model call, narration clip and second the sandbox ran has been billed to the
   * context's task.
   *
   * @param file The project file.
   * @param input The requester's instructions and checkpoint level.
   * @param context The models and task to edit with.
   * @return The remade video, its timed script, its quality report, and its new project file.
   * @throws {Error} If the file isn't a project the agent can read, or the remake fails.
   */
  public async editProject(
    file: Attachment,
    input: EditInput,
    context: EditContext,
  ): Promise<Explainer> {
    const parsed = projectSchema.safeParse(parseJson(await file.text()));

    if (!parsed.success) {
      throw new Error(
        `${file.name} isn't a project file this agent delivered: ${parsed.error.message}`,
      );
    }

    const production = fromProject(parsed.data, NarrationServices.voice());

    const changes = await this.planChanges(
      production,
      input.instructions,
      context,
    );

    const { state, records } = await this.approveChanges(
      production,
      changes,
      input,
      context,
    );

    await context.task.update(state.summary);

    return ExplainerServices.remake(
      { ...production, checkpoints: records },
      toProductionChanges(state),
      {
        ...context,
        checkpoints: input.checkpoints,
      },
    );
  }

  private async planChanges(
    production: StyledProduction,
    instructions: string,
    context: EditContext,
  ) {
    const { models, task } = context;

    const result = await generateText({
      model: models.script,
      instructions: this.changesInstructions(),
      prompt: this.changesPrompt(production, instructions),
      output: Output.object({ schema: projectChangesSchema }),
      abortSignal: task.signal,
    });

    task.incrementCost(computeUsageCostCents(models.script, result.usage));

    return result.output;
  }

  private async approveChanges(
    production: StyledProduction,
    changes: ProjectChanges,
    { instructions, checkpoints }: EditInput,
    context: EditContext,
  ) {
    const { models, task } = context;

    if (!asksAt(checkpoints, "edit")) return { state: changes, records: [] };

    return CheckpointServices.run<ProjectChanges>(
      {
        key: "edit",
        state: changes,
        present: (planned) => ({
          artifacts: [
            artifact(projectChangesMarkdown(planned), {
              name: "planned-changes.md",
              mimeType: "text/markdown",
              key: "checkpoint-edit",
            }),
          ],
          question:
            "Here's what I'll change in the video, in planned-changes.md. Reply \"approve\" to " +
            "make these changes, or tell me what to do differently.",
          options: [],
        }),
        apply: (planned, decision) =>
          this.planChanges(
            production,
            `${instructions}\n\n${this.withNotes(`Your earlier plan:\n${this.changesSummary(planned)}`, decision)}`,
            context,
          ),
      },
      { task, model: models.review },
    );
  }

  private changesSummary({
    summary,
    scriptNotes,
    styleId,
    scenes,
  }: ProjectChanges) {
    return [
      summary,
      ...(scriptNotes ? [`Script: ${scriptNotes}`] : []),
      ...(styleId ? [`Style: ${styleId}`] : []),
      ...scenes.map(
        ({ sceneNumber, notes }) => `Scene ${sceneNumber}: ${notes}`,
      ),
    ].join("\n");
  }

  private withNotes(planned: string, decision: ChangeDecision) {
    switch (decision.action) {
      case "choose":
        return `${planned}\n\nThe requester picked: ${decision.optionId}`;

      case "revise":
        return `${planned}\n\nThe requester's notes on this plan: ${decision.notes}`;

      default: {
        const unhandled: never = decision;

        throw new Error(
          `Unhandled checkpoint decision: ${JSON.stringify(unhandled)}`,
        );
      }
    }
  }

  private changesInstructions() {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("task", (taskSection) => {
      taskSection.subsection("Introduction", (subsection) => {
        subsection
          .text(
            "You plan changes to an explainer video the AgentJam video agent made. You see its " +
              "script and art style, and the requester's instructions, and you sort the " +
              "instructions into the changes the agent can make, each redone without touching the rest.",
          )
          .unorderedList("The changes are:", (list) => {
            list
              .bullet(
                "scriptNotes: anything that changes what the narrator says or how the video is " +
                  "structured, such as rewording, adding or cutting beats, or a new length. Only " +
                  "beats whose narration changes are recorded again",
              )
              .bullet(
                `styleId: a new art style, one of ${STYLE_IDS.join(", ")}, which animates every scene again`,
              )
              .bullet(
                "scenes: changes to how one scene looks or moves without changing its narration, " +
                  "such as colors, layout or a clearer diagram",
              );
          })
          .text(
            "Leave out anything the instructions don't ask for, and write each change in full.",
          );
      });
    });

    return renderer.render();
  }

  private changesPrompt(production: StyledProduction, instructions: string) {
    const renderer = new MarkdownPromptRenderer();
    const { script } = production.drafted;

    renderer.section("video", (videoSection) => {
      videoSection
        .subsection("Instructions", (subsection) => {
          subsection.text(instructions);
        })
        .subsection("Style", (subsection) => {
          subsection.text(
            `${production.style.pack.id}: ${production.style.pack.summary}`,
          );
        })
        .subsection("Script", (subsection) => {
          subsection.text(`"${script.title}"`);

          script.scenes.forEach(({ number, title, beats }) =>
            subsection.unorderedList(`Scene ${number}: ${title}`, (list) => {
              beats.forEach(({ narration, visuals }) =>
                list.bullet(`"${narration}" On screen: ${visuals}`),
              );
            }),
          );
        });
    });

    return renderer.render();
  }
}

export const EditingServices = new Services();
