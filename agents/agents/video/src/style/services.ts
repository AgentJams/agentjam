import { MarkdownPromptRenderer } from "@4arch/strompt";
import { computeUsageCostCents } from "@agentjam/lib-costs";
import type { BilledTask } from "@agentjam/lib-harness";
import { mapWithConcurrency } from "@agentjam/lib-utils";
import { generateText, Output, type LanguageModel, type UserContent } from "ai";
import { FRAME_OFFSET_SECONDS } from "../animation/constants.js";
import { AnimationServices } from "../animation/services.js";
import { SandboxServices } from "../sandbox/services.js";
import type { ExplainerBrief, Script } from "../script/types.js";
import {
  BAKEOFF_CANDIDATES,
  DEFAULT_STYLE_ID,
  MAX_BAKEOFF_STEPS,
  STYLE_PACKS,
} from "./constants.js";
import {
  candidatesSchema,
  stillScoresSchema,
  type StyleContext,
  type StyleId,
  type StyleSelection,
  type StyleStill,
  type StyleTake,
} from "./types.js";
import {
  pickCandidates,
  rankStills,
  requestedStyle,
  styleBlock,
} from "./utils.js";

class Services {
  /**
   * Picks the video's art style. A requested style is used as is. Otherwise a model shortlists
   * `BAKEOFF_CANDIDATES` styles for the script, each candidate animates the first beat in a short
   * loop, and the review model scores a still of each, so the best-looking take wins and becomes
   * scene 1's starting point.
   *
   * Precondition: the workspace holds the narration and its transcribed words.
   *
   * Postcondition: every model call's usage has been billed to the animation context's task.
   *
   * @param brief The video's brief, with the requested style and any notes on it.
   * @param context The animation context, without a style, and the models that shortlist and score styles.
   * @return The chosen style, how it was chosen, each candidate's score, the stills, and the winning hook's code.
   */
  public async select(
    brief: ExplainerBrief,
    context: StyleContext,
  ): Promise<StyleSelection> {
    const { animation, chooser, reviewer } = context;
    const { task, script, workspace } = animation;

    if (brief.style !== "auto") return requestedStyle(brief.style);

    const candidates = await this.chooseCandidates(
      script,
      brief.styleNotes,
      chooser,
      task,
      task.signal,
    );

    const styles = candidates
      .map((styleId) => STYLE_PACKS[styleId].name)
      .join(", ");

    const takes = (
      await task.step(
        `Trying ${styles} styles on the opening`,
        () =>
          mapWithConcurrency(candidates, BAKEOFF_CANDIDATES, (styleId) =>
            this.hookTake(styleId, candidates.indexOf(styleId), context),
          ),
        { done: `Tried ${styles} styles on the opening` },
      )
    ).filter((take) => take !== undefined);

    if (takes.length === 0) {
      return {
        pack: STYLE_PACKS[DEFAULT_STYLE_ID],
        source: "fallback",
        candidates: candidates.map((styleId) => ({
          styleId,
          score: 0,
          reason: "Never rendered",
        })),
        starterCode: undefined,
        stills: [],
      };
    }

    const stills = await Promise.all(
      takes.map(async ({ pack, take }) => ({
        styleId: pack.id,
        code: take.code,
        still: await SandboxServices.contactSheet(
          workspace,
          `${take.scene.className}_still`,
          take.preview.videoPath,
          [
            {
              seconds: Math.max(
                0,
                (take.preview.timeline.at(-1)?.endSeconds ?? 0) -
                  FRAME_OFFSET_SECONDS,
              ),
              label: pack.name,
            },
          ],
          task.signal,
        ),
      })),
    );

    const scores = await this.scoreStills(
      script,
      stills,
      reviewer,
      task,
      task.signal,
    );

    const rendered = takes.map(({ pack }) => pack.id);
    const { ranked, winner } = rankStills(rendered, scores);

    const winningTake =
      takes.find(({ pack }) => pack.id === winner) ?? takes[0]!;

    return {
      pack: winningTake.pack,
      source: "bake-off",
      candidates: candidates.map(
        (styleId) =>
          ranked.find((score) => score.styleId === styleId) ?? {
            styleId,
            score: 0,
            reason: "Never rendered",
          },
      ),
      starterCode: winningTake.take.code,
      stills,
    };
  }

  private async chooseCandidates(
    script: Script,
    styleNotes: string | undefined,
    model: LanguageModel,
    task: BilledTask,
    signal: AbortSignal,
  ): Promise<StyleId[]> {
    const result = await generateText({
      model,
      instructions: this.candidateInstructions(),
      prompt: this.candidatePrompt(script, styleNotes),
      output: Output.object({ schema: candidatesSchema }),
      abortSignal: signal,
    });

    task.incrementCost(computeUsageCostCents(model, result.usage));

    return pickCandidates(result.output);
  }

  private async hookTake(
    styleId: StyleId,
    index: number,
    { animation }: StyleContext,
  ): Promise<StyleTake | undefined> {
    const pack = STYLE_PACKS[styleId];
    const [firstScene] = animation.script.scenes;

    const hook = {
      ...firstScene!,
      className: `StyleHook${index + 1}`,
      beats: firstScene!.beats.slice(0, 1),
    };

    try {
      const take = await AnimationServices.animateScene(
        hook,
        { ...animation, style: pack },
        { maxSteps: MAX_BAKEOFF_STEPS },
      );

      return { pack, take };
    } catch (error) {
      animation.task.signal.throwIfAborted();

      console.error(
        `The ${pack.name} take on the opening never rendered`,
        error,
      );

      return undefined;
    }
  }

  private async scoreStills(
    script: Script,
    stills: StyleStill[],
    model: LanguageModel,
    task: BilledTask,
    signal: AbortSignal,
  ) {
    const content: UserContent = [
      { type: "text", text: this.scorePrompt(script, stills) },
      ...stills.flatMap(({ styleId, still }) => [
        { type: "text" as const, text: `Style "${styleId}":` },
        { type: "file" as const, data: still, mediaType: "image/jpeg" },
      ]),
    ];

    const result = await generateText({
      model,
      instructions: this.scoreInstructions(),
      messages: [{ role: "user", content }],
      output: Output.object({ schema: stillScoresSchema }),
      abortSignal: signal,
    });

    task.incrementCost(computeUsageCostCents(model, result.usage));

    return result.output;
  }

  private candidateInstructions() {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("task", (taskSection) => {
      taskSection
        .subsection("Introduction", (subsection) => {
          subsection.text(
            "You are the art director of the AgentJam video agent, which makes narrated, animated " +
              `explainer videos. Shortlist the ${BAKEOFF_CANDIDATES} art styles that would suit a ` +
              "video best, best first. Animators will try each on the video's opening, and the best " +
              "looking take wins.",
          );
        })
        .subsection("Styles", (subsection) => {
          subsection.unorderedList(
            "Choose from these styles, by id:",
            (styles) => {
              Object.values(STYLE_PACKS).forEach(({ id, summary, suitedFor }) =>
                styles.bullet(`${id}: ${summary}. Suits ${suitedFor}`),
              );
            },
          );
        })
        .subsection("Choosing", (subsection) => {
          subsection.unorderedList("Weigh:", (factors) => {
            factors
              .bullet(
                "How well the style fits the topic and what the visuals need to show",
              )
              .bullet("The audience, and the tone the narration takes")
              .bullet(
                "Any notes the requester gave on the style, which come first",
              );
          });
        });
    });

    return renderer.render();
  }

  private candidatePrompt(script: Script, styleNotes: string | undefined) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("video", (videoSection) => {
      videoSection
        .subsection("Title", (subsection) => {
          subsection.text(script.title);
        })
        .subsection("Scenes", (subsection) => {
          subsection.orderedList("The script's scenes:", (scenes) => {
            script.scenes.forEach(({ title, visualPlan }) =>
              scenes.bullet(`${title}: ${visualPlan}`),
            );
          });
        });

      if (styleNotes) {
        videoSection.subsection("Requester's Notes", (subsection) => {
          subsection.text(styleNotes);
        });
      }
    });

    return renderer.render();
  }

  private scoreInstructions() {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("task", (taskSection) => {
      taskSection
        .subsection("Introduction", (subsection) => {
          subsection.text(
            "You judge a style bake-off for an explainer video. Each candidate style animated the " +
              "video's first beat, and you see one still of each. Score every still from 1 to 10 " +
              "on how well it delivers its own style's signature traits, how legible and balanced " +
              "the frame is, and how well it suits the video.",
          );
        })
        .subsection("Scoring", (subsection) => {
          subsection.unorderedList("Score lower when", (penalties) => {
            penalties
              .bullet(
                "Text is clipped, overlapping, too small, or low in contrast",
              )
              .bullet(
                "The frame breaks its style's traits or shows one of its known failures",
              )
              .bullet(
                "The frame is empty, cluttered, or doesn't show what the narration describes",
              );
          });
        });
    });

    return renderer.render();
  }

  private scorePrompt(script: Script, stills: StyleStill[]) {
    const renderer = new MarkdownPromptRenderer();
    // INVARIANT: `toScript` gives every script a scene, and every scene a beat.
    const opening = script.scenes[0]!.beats[0]!;

    renderer.section("bake-off", (bakeOffSection) => {
      bakeOffSection.subsection("Opening", (subsection) => {
        subsection
          .text(`Video: ${script.title}`)
          .text(`Narration: "${opening.narration}"`)
          .text(`Planned visuals: ${opening.visuals}`);
      });

      stills.forEach(({ styleId }) =>
        styleBlock(bakeOffSection, STYLE_PACKS[styleId]),
      );
    });

    return renderer.render();
  }
}

export const StyleServices = new Services();
