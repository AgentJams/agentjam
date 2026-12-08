import { MarkdownPromptRenderer } from "@4arch/strompt";
import { computeUsageCostCents } from "@agentjam/lib-costs";
import type { BilledTask } from "@agentjam/lib-harness";
import {
  generateText,
  Output,
  type LanguageModel,
  type ModelMessage,
} from "ai";
import {
  MAX_BEAT_SECONDS,
  MAX_ON_SCREEN_WORDS,
  MAX_SCRIPT_REVISIONS,
  MAX_TEXT_PHRASES_PER_BEAT,
  MIN_BEAT_SECONDS,
} from "../quality/constants.js";
import { scriptIssues } from "../quality/utils.js";
import {
  MAX_BEATS_PER_SCENE,
  MAX_SCENES,
  SECONDS_PER_SCENE,
  SPEAKING_WORDS_PER_SECOND,
} from "./constants.js";
import {
  draftScriptSchema,
  type DraftedScript,
  type ExplainerBrief,
  type ScriptFeedback,
} from "./types.js";
import { toDraft, toScript } from "./utils.js";

class Services {
  /**
   * Drafts an explainer's script as scenes of beats, each pairing a line of narration with what
   * happens on screen while it's spoken. The draft is checked with `scriptIssues`, and the model
   * revises it up to `MAX_SCRIPT_REVISIONS` times to fix what the check finds. Given the requester's
   * feedback on an earlier script, the model revises that script instead of starting over.
   *
   * Postcondition: the model's token usage has been billed to `task`.
   *
   * @param brief The topic, audience and target length of the video.
   * @param model The model that writes the script.
   * @param task The task the model's usage is billed to.
   * @param signal Aborts the model calls when the task is canceled.
   * @param feedback An earlier script and the requester's notes on it, to revise.
   * @return The numbered draft with the fewest issues, and the issues it still has.
   * @throws {Error} If the model drafts no narration.
   */
  public async draftScript(
    brief: ExplainerBrief,
    model: LanguageModel,
    task: BilledTask,
    signal: AbortSignal,
    feedback?: ScriptFeedback,
  ): Promise<DraftedScript> {
    const messages: ModelMessage[] = [
      { role: "user", content: this.prompt(brief) },
      ...(feedback
        ? [
            {
              role: "assistant" as const,
              content: JSON.stringify(toDraft(feedback.script)),
            },
            {
              role: "user" as const,
              content: this.feedbackPrompt(feedback.notes),
            },
          ]
        : []),
    ];

    let best: DraftedScript | undefined;

    for (let attempt = 0; attempt <= MAX_SCRIPT_REVISIONS; attempt++) {
      const result = await generateText({
        model,
        instructions: this.instructions(),
        messages,
        output: Output.object({ schema: draftScriptSchema }),
        abortSignal: signal,
      });

      task.incrementCost(computeUsageCostCents(model, result.usage));

      const script = toScript(result.output);
      const issues = scriptIssues(script);

      if (!best || issues.length < best.issues.length)
        best = { script, issues };

      if (issues.length === 0) break;

      messages.push(
        { role: "assistant", content: JSON.stringify(result.output) },
        { role: "user", content: this.revisionPrompt(issues) },
      );
    }

    return best!;
  }

  private feedbackPrompt(notes: string) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("feedback", (feedbackSection) => {
      feedbackSection.subsection("Requester's Notes", (subsection) => {
        subsection
          .text(notes)
          .text(
            "Rewrite the script to address these notes. Change only what they ask for, and keep " +
              "every other scene and beat word for word, since unchanged beats keep their recorded " +
              "narration and animation.",
          );
      });
    });

    return renderer.render();
  }

  private revisionPrompt(issues: string[]) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("revision", (revisionSection) => {
      revisionSection.subsection("Issues", (subsection) => {
        subsection
          .unorderedList(
            "A check of your script found these issues:",
            (list) => {
              issues.forEach((issue) => list.bullet(issue));
            },
          )
          .text(
            "Rewrite the whole script to fix every issue, keeping what already works. Scenes and " +
              "beats are numbered from 1, in order.",
          );
      });
    });

    return renderer.render();
  }

  private instructions() {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("task", (taskSection) => {
      taskSection
        .subsection("Introduction", (subsection) => {
          subsection.text(
            "You are the scriptwriter of the AgentJam video agent, which makes narrated explainer " +
              "videos animated with Manim, in the style of 3Blue1Brown. You write the script: what " +
              "the narrator says, and what the viewer sees while they say it. Animators turn each " +
              "scene into Manim code afterwards, and a text-to-speech voice reads the narration.",
          );
        })
        .subsection("Structure", (subsection) => {
          subsection.unorderedList(
            "A script is a list of scenes, and each scene is a list of beats:",
            (structure) => {
              structure
                .bullet(
                  "A scene explains one idea on one visual canvas. Its visualPlan describes the layout " +
                    "and the objects that persist across its beats, so its animator can keep them consistent",
                )
                .bullet(
                  "A beat is one to three sentences of narration and the animation that plays while " +
                    "they're spoken. The animation starts with the narration and must fit within it",
                )
                .bullet(
                  `Each beat's narration should take ${MIN_BEAT_SECONDS} to ${MAX_BEAT_SECONDS} seconds ` +
                    `to say, about ${MIN_BEAT_SECONDS * SPEAKING_WORDS_PER_SECOND} to ` +
                    `${MAX_BEAT_SECONDS * SPEAKING_WORDS_PER_SECOND} words`,
                )
                .bullet(
                  `Write at most ${MAX_SCENES} scenes of at most ${MAX_BEATS_PER_SCENE} beats each`,
                );
            },
          );
        })
        .subsection("Narration", (subsection) => {
          subsection.unorderedList(
            "Write the narration for a voice:",
            (guidelines) => {
              guidelines
                .bullet(
                  'Spell out symbols, formulas and numbers as spoken words, e.g. "x squared plus one" ' +
                    'rather than "x^2 + 1", since the voice reads the text literally',
                )
                .bullet(
                  "Never include stage directions, markup, or speaker labels",
                )
                .bullet(
                  'Refer to what\'s on screen ("this curve", "the blue square") so the narration and visuals feel tied together',
                )
                .bullet(
                  "Build intuition before formalism, and use concrete examples",
                );
            },
          );
        })
        .subsection("Visuals", (subsection) => {
          subsection.unorderedList(
            "Describe visuals Manim can draw well:",
            (guidelines) => {
              guidelines
                .bullet(
                  "Shapes, graphs, axes, number lines, arrows, LaTeX equations, text labels, and " +
                    "transformations between them",
                )
                .bullet(
                  'Name concrete objects, positions and colors, e.g. "a blue circle of radius 2 at the ' +
                    'left, with its radius drawn as a yellow line"',
                )
                .bullet(
                  'Say how things move, e.g. "drawn", "grows", "slides left", "transforms into" or ' +
                    '"is highlighted", rather than only that they are shown or appear',
                )
                .bullet(
                  "Keep at most a few elements on screen at once, removing old ones before adding new ones",
                )
                .bullet(
                  "Never rely on photographs, video footage, or external images",
                );
            },
          );
        })
        .subsection("On-Screen Text", (subsection) => {
          subsection.unorderedList(
            "List every piece of text a beat writes on screen in its onScreenText:",
            (guidelines) => {
              guidelines
                .bullet(
                  `Keep each piece to at most ${MAX_ON_SCREEN_WORDS} words. The narration carries the rest`,
                )
                .bullet(
                  `Use at most ${MAX_TEXT_PHRASES_PER_BEAT} levels of text per beat, such as a heading and a caption. Single-word labels don't count`,
                )
                .bullet(
                  "Say every number that's on screen in the beat's narration",
                )
                .bullet(
                  "Show ideas as shapes, graphs and motion rather than text. Never open or close the " +
                    "video on a beat that's mostly text",
                );
            },
          );
        });
    });

    return renderer.render();
  }

  private prompt({ topic, audience, durationSeconds }: ExplainerBrief) {
    const wordBudget = Math.round(durationSeconds * SPEAKING_WORDS_PER_SECOND);

    const sceneCount = Math.max(
      1,
      Math.round(durationSeconds / SECONDS_PER_SCENE),
    );

    const renderer = new MarkdownPromptRenderer();

    renderer.section("user request", (requestSection) => {
      requestSection.subsection("Topic", (subsection) => {
        subsection.text(topic);
      });

      if (audience) {
        requestSection.subsection("Audience", (subsection) => {
          subsection.text(audience);
        });
      }

      requestSection.subsection("Length", (subsection) => {
        subsection.text(
          `The video should last about ${durationSeconds} seconds, so write about ${wordBudget} ` +
            `words of narration in total, across about ${sceneCount} scenes.`,
        );
      });
    });

    return renderer.render();
  }
}

export const ScriptServices = new Services();
