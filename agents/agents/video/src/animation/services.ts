import { MarkdownPromptRenderer } from "@4arch/strompt";
import { computeUsageCostCents } from "@agentjam/lib-costs";
import { mapWithConcurrency } from "@agentjam/lib-utils";
import { generateText, stepCountIs, tool } from "ai";
import { z } from "zod";
import { MIN_CODE_FONT_SIZE } from "../quality/constants.js";
import { codeIssues } from "../quality/utils.js";
import { MANIM_VERSION, PREVIEW_RENDER } from "../sandbox/constants.js";
import { SandboxServices } from "../sandbox/services.js";
import type { Workspace } from "../sandbox/types.js";
import type { Scene } from "../script/types.js";
import type { StylePack } from "../style/types.js";
import { paletteIssues, sandboxStyle, styleBlock } from "../style/utils.js";
import {
  ANIMATION_CONCURRENCY,
  MAX_ANIMATION_STEPS,
  SCENES_GROUP,
} from "./constants.js";
import {
  renderSceneInputSchema,
  type AnimatedScene,
  type AnimateOptions,
  type AnimationContext,
  type Preview,
  type PreviewResult,
  type SceneRevision,
} from "./types.js";
import {
  beatOrderProblem,
  contactFrames,
  layoutNotes,
  metricNotes,
  overrunNotes,
} from "./utils.js";

const EXAMPLE_SCENE = `from manim import *
from narrated_scene import NarratedScene


class Scene1(NarratedScene):
    def construct(self):
        with self.beat("s1b1") as duration:
            circle = Circle(radius=2, color=self.palette.primary)
            self.play(Create(circle), run_time=min(1.2, duration), rate_func=rate_functions.ease_out_cubic)

        with self.beat("s1b2") as duration:
            radius = Line(circle.get_center(), circle.point_at_angle(0), color=self.palette.accent)
            label = MathTex("r", color=self.palette.accent).next_to(radius, UP)
            self.play(Create(radius), run_time=1)
            self.until_word("radius", lead=0.2)
            self.play(Write(label), run_time=0.8)

        with self.beat("s1b3") as duration:
            area = MathTex(r"A = \\pi r^2").to_edge(DOWN)
            self.play(Write(area), run_time=min(1.2, duration))
            self.play(Indicate(area), run_time=1)
            self.wait(max(0, duration - 2.7))
            self.play(FadeOut(circle, radius, label, area), run_time=0.5, rate_func=rate_functions.ease_in_cubic)`;

class Services {
  public animateScenes(
    scenes: Scene[],
    context: AnimationContext,
    starters: Map<number, string> = new Map(),
  ): Promise<AnimatedScene[]> {
    return mapWithConcurrency(scenes, ANIMATION_CONCURRENCY, (scene) =>
      this.animateScene(scene, context, {
        starterCode: starters.get(scene.number),
      }),
    );
  }

  public animateScene(
    scene: Scene,
    context: AnimationContext,
    options: AnimateOptions = {},
  ): Promise<AnimatedScene> {
    const { task, script } = context;
    const label = `scene ${scene.number} of ${script.scenes.length}: ${scene.title}`;

    return task.step(
      `${options.revision ? "Revising" : "Animating"} ${label}`,
      () => this.writeScene(scene, context, options),
      {
        group: SCENES_GROUP,
        done: `Finished ${options.revision ? "revising" : "animating"} ${label}`,
      },
    );
  }

  /**
   * Writes and previews one scene's Manim code in a model loop: the model renders a preview with
   * `renderScene`, sees the error or a contact sheet with notes from the quality checks, and fixes
   * the code until it calls `submitScene`.
   *
   * Postcondition: every model call's usage has been billed to the context's task.
   *
   * @param scene The scene to animate.
   * @param context The model, task, workspace, script, narration lengths and style to animate with.
   * @param options The scene's current code and a review's issues to revise instead of writing the
   * scene from scratch, code to start from, and a step limit below `MAX_ANIMATION_STEPS`.
   * @return The scene's code, its latest preview, and that preview's notes.
   * @throws {Error} If the scene never renders successfully.
   */
  private async writeScene(
    scene: Scene,
    context: AnimationContext,
    { revision, starterCode, maxSteps = MAX_ANIMATION_STEPS }: AnimateOptions,
  ): Promise<AnimatedScene> {
    const { model, task } = context;

    let latestRender: AnimatedScene | undefined;
    let lastWorking: AnimatedScene | undefined;
    let submitted: AnimatedScene | undefined;

    const tools = {
      renderScene: tool({
        description:
          "Writes the scene file and renders a low-resolution preview. Returns the error output " +
          "if the render fails, or a contact sheet of the middle and end of every beat, with notes " +
          "from automatic quality checks, if it succeeds",
        inputSchema: renderSceneInputSchema,
        execute: async ({ code }): Promise<PreviewResult> => {
          const { result, take } = await this.preview(scene, code, context);

          latestRender = take && { scene, code, notes: result.notes, ...take };
          if (latestRender) lastWorking = latestRender;

          return result;
        },
        toModelOutput: ({ output }) => ({
          type: "content",
          value: [
            { type: "text", text: output.message },
            ...(output.sheet
              ? [
                  {
                    type: "file" as const,
                    data: { type: "data" as const, data: output.sheet },
                    mediaType: "image/jpeg",
                  },
                ]
              : []),
          ],
        }),
      }),
      submitScene: tool({
        description:
          "Submits the code of your latest successful render as the finished scene",
        inputSchema: z.object({}),
        execute: async () => {
          if (!latestRender) {
            return "Error: your latest render failed. Fix it and render again before submitting";
          }

          submitted = latestRender;

          return "Submitted";
        },
      }),
    };

    await generateText({
      model,
      instructions: this.instructions(context.style, maxSteps),
      prompt: this.prompt(scene, context, revision, starterCode),
      tools,
      abortSignal: task.signal,
      stopWhen: [() => submitted !== undefined, stepCountIs(maxSteps)],
      onStepEnd: (step) =>
        task.incrementCost(computeUsageCostCents(model, step.usage)),
    });

    const result = submitted ?? lastWorking;

    if (result === undefined) {
      throw new Error(`Scene ${scene.number} never rendered successfully`);
    }

    return result;
  }

  private async preview(
    scene: Scene,
    code: string,
    { task, workspace, clipDurations, style }: AnimationContext,
  ): Promise<Preview> {
    const codeNotes = [
      ...codeIssues(code, clipDurations),
      ...paletteIssues(code, style),
    ];

    const render = await SandboxServices.renderScene(
      workspace,
      scene,
      code,
      PREVIEW_RENDER,
      sandboxStyle(style),
      task.signal,
    );

    if (!render.ok) {
      const message = [
        `The render failed:\n${render.error}`,
        ...codeNotes,
      ].join("\n");

      return {
        result: { ok: false, message, notes: codeNotes, sheet: undefined },
        take: undefined,
      };
    }

    const orderProblem = beatOrderProblem(scene, render.timeline);

    if (orderProblem) {
      return {
        result: {
          ok: false,
          message: orderProblem,
          notes: [orderProblem],
          sheet: undefined,
        },
        take: undefined,
      };
    }

    const [sheet, measuredNotes] = await Promise.all([
      SandboxServices.contactSheet(
        workspace,
        `${scene.className}_preview`,
        render.videoPath,
        contactFrames(render.timeline),
        task.signal,
      ),
      this.measuredNotes(workspace, scene, render.videoPath, task.signal),
    ]);

    const notes = [
      ...codeNotes,
      ...overrunNotes(render.timeline, clipDurations),
      ...layoutNotes(render.audit),
      ...measuredNotes,
    ];

    const message = [
      "The render succeeded. The attached contact sheet shows the middle and end of every beat, " +
        "labeled by beat id. Check it for overlapping or clipped elements, unreadable text, and " +
        "visuals that don't match the script.",
      notes.length
        ? "Automatic checks found these issues. Fix them and render again:"
        : "Automatic checks found no issues. If the sheet looks right, call submitScene.",
      ...notes.map((note) => `- ${note}`),
    ].join("\n");

    return {
      result: {
        ok: true,
        message,
        notes,
        sheet: Buffer.from(sheet).toString("base64"),
      },
      take: { preview: render, sheet },
    };
  }

  private async measuredNotes(
    workspace: Workspace,
    scene: Scene,
    videoPath: string,
    signal: AbortSignal,
  ) {
    try {
      return metricNotes(
        await SandboxServices.measureScene(workspace, scene, videoPath, signal),
      );
    } catch (error) {
      signal.throwIfAborted();
      console.error(`Measuring scene ${scene.number} failed`, error);

      return [];
    }
  }

  private instructions(style: StylePack, maxSteps: number) {
    const renderer = new MarkdownPromptRenderer();
    const [enterMin, enterMax] = style.timing.enterSeconds;
    const [exitMin, exitMax] = style.timing.exitSeconds;

    renderer.section("task", (taskSection) => {
      taskSection
        .subsection("Introduction", (subsection) => {
          subsection.text(
            "You are an animator for the AgentJam video agent, which makes narrated explainer " +
              `videos in the ${style.name} art style. You turn one scene of a script into Manim ` +
              `Community v${MANIM_VERSION} code. Each beat of the scene has narration that's ` +
              "already recorded, and your animation plays while it's spoken.",
          );
        })
        .subsection("Scene Files", (subsection) => {
          subsection
            .unorderedList("A scene file must follow these rules:", (rules) => {
              rules
                .bullet(
                  "Import `from manim import *` and `from narrated_scene import NarratedScene`, and " +
                    "define exactly one class, named as the scene's class name, that subclasses NarratedScene",
                )
                .bullet(
                  'Wrap the animations of each beat in `with self.beat("<beat id>") as duration:`, ' +
                    "for every beat, once each, in the listed order. Nothing may play outside a beat",
                )
                .bullet(
                  "`duration` is the length of the beat's narration in seconds. Keep the beat's total " +
                    "run_time within it, and never wait out the rest, since the beat does that itself",
                )
                .bullet(
                  'Inside a beat, `self.until_word("word", lead=0.2)` waits until 0.2 seconds before ' +
                    "the narration speaks that word, so a reveal lands as it's said. Use it for each " +
                    "beat's key reveal, with a word from that beat's narration",
                )
                .bullet(
                  "Fade out everything still on screen at the end of the last beat, so the next scene starts clean",
                )
                .bullet(
                  "Never read files, images, sounds or the network. NarratedScene seeds random and " +
                    "numpy.random, so use those for any randomness",
                );
            })
            .documents(
              "Here is an example scene file",
              "example",
              "scene file",
              (documents) => {
                documents.document(EXAMPLE_SCENE);
              },
            );
        })
        .subsection("Manim", (subsection) => {
          subsection.unorderedList(
            "Write correct, legible Manim:",
            (guidelines) => {
              guidelines
                .bullet(
                  `Use the Manim Community v${MANIM_VERSION} API only. ManimGL names such as ` +
                    "ShowCreation, TextMobject, TexMobject, GraphScene and CONFIG don't exist",
                )
                .bullet(
                  "Use Text for words and MathTex for math, since LaTeX is installed. Keep text at a " +
                    `font_size of at least ${MIN_CODE_FONT_SIZE}, including after any scaling`,
                )
                .bullet(
                  "The frame is about 14.2 units wide and 8 tall, centered on the origin. Keep everything " +
                    "inside it with a margin, using next_to, arrange, to_edge and scale_to_fit_width",
                )
                .bullet(
                  "Never overlap text with other objects. Remove objects you're done with before adding new ones",
                )
                .bullet("Give text strong contrast with what's behind it")
                .bullet(
                  "Take every color from `self.palette`, never from hex codes or Manim's named colors, " +
                    "and keep one role per kind of object across the scene",
                );
            },
          );
        });

      styleBlock(taskSection, style);

      if (style.helpers.length) {
        taskSection.subsection("Style Helpers", (subsection) => {
          subsection.unorderedList(
            "The style comes with helpers. Use them for its signature traits:",
            (helpers) => {
              style.helpers.forEach((helper) => helpers.bullet(helper));
            },
          );
        });
      }

      taskSection
        .subsection("Style Example", (subsection) => {
          subsection.documents(
            `Here is how ${style.name} objects are built`,
            "style",
            "snippet",
            (documents) => {
              documents.document(style.example);
            },
          );
        })
        .subsection("Timing", (subsection) => {
          subsection.unorderedList(
            "Time the motion so it feels deliberate:",
            (guidelines) => {
              guidelines
                .bullet(
                  `Objects enter over ${enterMin} to ${enterMax} seconds, easing out, e.g. ` +
                    "`rate_func=rate_functions.ease_out_cubic`",
                )
                .bullet(
                  `Objects exit over ${exitMin} to ${exitMax} seconds, easing in, e.g. ` +
                    "`rate_func=rate_functions.ease_in_cubic`",
                )
                .bullet(
                  "Write text only once the objects it labels have settled",
                )
                .bullet(
                  "Never leave the frame frozen for more than a few seconds. Highlight, indicate or " +
                    "transform what the narration mentions",
                )
                .bullet(
                  "Animate every object in and out rather than adding or removing it in a single frame",
                );
            },
          );
        })
        .subsection("Workflow", (subsection) => {
          subsection.orderedList("Work through these steps:", (steps) => {
            steps
              .bullet(
                "Write the complete scene file and render it with renderScene",
              )
              .bullet(
                "If the render fails, read the error, fix the code and render again",
              )
              .bullet(
                "If it succeeds, fix every issue the automatic checks report, and inspect the contact " +
                  "sheet for overlapping or clipped elements, unreadable text, and visuals that don't " +
                  "match the script, then render again",
              )
              .bullet(
                `Call submitScene once the checks pass and the sheet looks right. You have at most ${maxSteps} steps`,
              );
          });
        });
    });

    return renderer.render();
  }

  private prompt(
    scene: Scene,
    { script, clipDurations }: AnimationContext,
    revision: SceneRevision | undefined,
    starterCode: string | undefined,
  ) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("scene", (sceneSection) => {
      sceneSection
        .subsection("Video", (subsection) => {
          subsection.orderedList(
            `The video "${script.title}" has these scenes:`,
            (scenes) => {
              script.scenes.forEach(({ number, title }) =>
                scenes.bullet(
                  number === scene.number ? `${title} (this scene)` : title,
                ),
              );
            },
          );
        })
        .subsection("This Scene", (subsection) => {
          subsection
            .text(`Class name: ${scene.className}`)
            .text(`Visual plan: ${scene.visualPlan}`);
        })
        .subsection("Beats", (subsection) => {
          subsection.orderedList("Animate these beats:", (beats) => {
            scene.beats.forEach(({ id, narration, visuals }) =>
              beats.bullet(
                `Beat "${id}", ${(clipDurations.get(id) ?? 0).toFixed(1)} seconds. ` +
                  `Narration: "${narration}" Visuals: ${visuals}`,
              ),
            );
          });
        });

      if (revision) {
        sceneSection.subsection("Revision", (subsection) => {
          subsection
            .unorderedList(
              "A reviewer watched this scene's final render and found these issues. Fix every one, " +
                "keeping the rest of the scene as it is:",
              (issues) => {
                revision.notes.forEach((note) => issues.bullet(note));
              },
            )
            .documents(
              "Here is the scene's current code",
              "code",
              "scene file",
              (documents) => {
                documents.document(revision.code);
              },
            );
        });
      }

      if (starterCode) {
        sceneSection.subsection("Starting Point", (subsection) => {
          subsection
            .text(
              `This code animates the scene's first beat, and was chosen as the best take on the ` +
                `art style. Build on it: rename its class to ${scene.className}, keep its look, and ` +
                "add the remaining beats.",
            )
            .documents(
              "Here is the starting code",
              "starter",
              "scene file",
              (documents) => {
                documents.document(starterCode);
              },
            );
        });
      }
    });

    return renderer.render();
  }
}

export const AnimationServices = new Services();
