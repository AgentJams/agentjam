import { MarkdownPromptRenderer } from "@4arch/strompt";
import { computeUsageCostCents } from "@agentjam/lib-costs";
import {
  cachedInstructions,
  clockNote,
  pruneImages,
  skillLines,
  timeIsUp,
  withCacheBreakpoint,
  type Skill,
  type StepCount,
} from "@agentjam/lib-harness";
import { mapWithConcurrency } from "@agentjam/lib-utils";
import { generateText, stepCountIs, tool, type ModelMessage } from "ai";
import type { LedgerRow } from "../brief/types.js";
import { ToolboxServices } from "../toolbox/services.js";
import { ShotCommands } from "./commands.js";
import { MAX_SHOT_STEPS, SHOT_CONCURRENCY, SHOTS_GROUP } from "./constants.js";
import {
  submitShotInputSchema,
  type ShotContext,
  type ShotMaterial,
  type ShotOrder,
  type ShotOutcome,
  type Submission,
} from "./types.js";
import { checkCommand, errorLines, layerNote, shotFile } from "./utils.js";

class Services {
  public buildAll(
    orders: ShotOrder[],
    context: ShotContext,
  ): Promise<ShotOutcome[]> {
    return mapWithConcurrency(orders, SHOT_CONCURRENCY, (order) =>
      context.task.step(
        `Building shot ${order.id}`,
        async (update) => {
          const outcome = await this.build(order, context);

          if (!outcome.rendered) {
            await update.fail(`Shot ${order.id} didn't render`);
          }

          return outcome;
        },
        {
          key: `shot-${order.id}`,
          group: SHOTS_GROUP,
          done: `Finished shot ${order.id}`,
        },
      ),
    );
  }

  /**
   * Builds one shot: a model writes the shot's page in the sandbox, checks it, looks at frames of
   * it and fixes what it sees, for up to `MAX_SHOT_STEPS` steps, then hands it in. Handing in runs
   * `vid check` with the text the shot's directions say must be on screen, and renders the shot when
   * the check passes; a failed check or render goes back to the model. A builder that runs out of
   * steps or time has its page rendered as it stands.
   *
   * Precondition: `vid new` has made the shot.
   *
   * Postcondition: every model call has been billed to the context's task and added to its clock.
   *
   * @param order The shot, the director's brief for it, and the ids of the directions it must meet.
   * @param context The models, sandbox, clock, skills and ledger the builder works with.
   * @return Whether the shot rendered, the builder's notes, and what the check still found wrong.
   */
  public async build(
    order: ShotOrder,
    context: ShotContext,
  ): Promise<ShotOutcome> {
    const { models, task, workspace, clock, skills, read, ledger } = context;

    const startedAt = Date.now();
    const shot = await ShotCommands.read(workspace, order.id);

    if (shot === undefined) {
      return {
        id: order.id,
        rendered: false,
        submitted: false,
        notes: `There is no shot ${order.id}. Make it with vid new before building it.`,
        problems: [],
        steps: 0,
        seconds: 0,
      };
    }

    const rows = ledger.rows.filter(({ id }) => order.directions.includes(id));
    const steps: StepCount = { used: 0, max: MAX_SHOT_STEPS };
    let accepted: { notes: string; submission: Submission } | undefined;

    const prompt: ModelMessage = {
      role: "user",
      content: this.prompt(
        order,
        await ShotCommands.material(workspace, shot),
        rows,
      ),
    };

    const result = await generateText({
      model: models.animation,
      instructions: cachedInstructions(this.instructions(skills)),
      messages: [prompt],
      tools: {
        ...ToolboxServices.tools({
          workspace,
          signal: task.signal,
          clock,
          steps,
          skills,
          read,
          scope: `shots/${shot.id}`,
          closingTool: "submitShot",
        }),
        submitShot: tool({
          description:
            "Hands the shot in. It is checked, and rendered at full quality when the check passes. A failed " +
            "check or render comes back to you to fix.",
          inputSchema: submitShotInputSchema,
          execute: async ({ notes }) => {
            const submission = await this.submit(
              shot.id,
              rows,
              context,
              timeIsUp(clock),
            );

            if (submission.accepted) accepted = { notes, submission };

            return `${submission.message}\n${clockNote(clock, steps)}`;
          },
        }),
      },
      abortSignal: task.signal,
      stopWhen: [() => accepted !== undefined, stepCountIs(MAX_SHOT_STEPS)],
      prepareStep: ({ stepNumber, messages }) => {
        steps.used = stepNumber + 1;

        return { messages: withCacheBreakpoint(pruneImages(messages)) };
      },
      onStepEnd: (step) => {
        const costCents = computeUsageCostCents(models.animation, step.usage);

        task.incrementCost(costCents);
        clock.spentCents += costCents;
      },
    });

    const { notes, submission } = accepted ?? {
      notes:
        "The builder ran out of steps or time before handing the shot in, so its page was rendered as it stood.",
      submission: await this.submit(shot.id, rows, context, true),
    };

    await ShotCommands.writeLog(workspace, shot.id, [
      prompt,
      ...result.responseMessages,
    ]);

    return {
      id: shot.id,
      rendered: submission.rendered,
      submitted: accepted !== undefined,
      notes,
      problems: submission.problems,
      steps: steps.used,
      seconds: Math.round((Date.now() - startedAt) / 1000),
    };
  }

  private async submit(
    id: string,
    rows: LedgerRow[],
    { workspace, task }: ShotContext,
    force: boolean,
  ): Promise<Submission> {
    const check = await ShotCommands.check(workspace, id, rows, task.signal);
    const problems = check.ok ? [] : errorLines(check.output);

    if (!check.ok && !force) {
      return {
        accepted: false,
        rendered: false,
        problems,
        message: `The shot was not rendered, because its check failed. Fix every error, then submit again.\n${check.output}`,
      };
    }

    const render = await ShotCommands.render(workspace, id, task.signal);

    if (!render.ok) {
      return {
        accepted: force,
        rendered: false,
        problems: [...problems, "The render failed"],
        message: `The render failed. Fix what it reports, then submit again.\n${render.output}`,
      };
    }

    return {
      accepted: true,
      rendered: true,
      problems,
      message: `The shot passed its check and was rendered.\n${render.output}`,
    };
  }

  private instructions(skills: Skill[]) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("task", (taskSection) => {
      taskSection
        .subsection("Introduction", (subsection) => {
          subsection
            .text(
              "You are a motion designer building one shot of an edited video. The shot is an HTML page that " +
                "HyperFrames renders frame by frame in headless Chrome, over or around footage of someone speaking. " +
                "A director gives you the shot, a brief for it, and the requester's directions it must meet.",
            )
            .text(
              "You work in a sandbox through tools: you write the page, check it, look at frames of it, fix what " +
                "you see, and hand it in. Nobody else designs this shot, and what you hand in goes into the video.",
            );
        })
        .subsection("The Shot's Files", (subsection) => {
          subsection.unorderedList(
            "Your shot is the directory shots/<id>/ of the project, which holds",
            (files) => {
              files
                .bullet(
                  "index.html: the page, made from a starter. It is the one file you must write",
                )
                .bullet(
                  "plate.mp4: the footage of the shot's span, and plate-<name>.mp4 for each treated copy made with vid plate",
                )
                .bullet(
                  "cutout.webm: the speaker cut out of the footage, with transparency, once vid matte has made it",
                )
                .bullet(
                  "words.json: each word said during the shot, with its start and end in seconds from the shot's start",
                )
                .bullet(
                  "faces.json and subject.json: where the speaker's face and body are over time, in the page's pixels",
                )
                .bullet(
                  "tokens.css: the project's colours, fonts and safe margin, as CSS custom properties",
                )
                .bullet(
                  "kit.js: helpers the starters load as window.kit, for timing to spoken words, fitting type and " +
                    "finding the room the speaker leaves. The composition-authoring skill documents them",
                )
                .bullet(
                  "studio/: fonts.css, and gsap, anime, d3 and rough to load with a script tag",
                );
            },
          );
        })
        .subsection("What The Renderer Requires", (subsection) => {
          subsection.unorderedList(
            "A page that breaks one of these renders wrong or not at all",
            (rules) => {
              rules
                .bullet(
                  "Keep the root element's data-composition-id, data-start, data-duration, data-width and data-height as the starter set them",
                )
                .bullet(
                  'Give an element that appears for part of the shot class="clip" with data-start and data-duration, in seconds of the shot',
                )
                .bullet(
                  "Layer with z-index. Footage is at the bottom, and the cutout goes above whatever sits behind the speaker",
                )
                .bullet(
                  'Drive all motion from one paused GSAP timeline registered as window.__timelines["<the composition id>"]. ' +
                    "The renderer seeks it, so nothing may run on its own: no CSS animations or transitions, no timers, no " +
                    "requestAnimationFrame, no randomness without a fixed seed",
                )
                .bullet(
                  "Use fromTo with explicit start and end values, at absolute times on the timeline",
                )
                .bullet(
                  "Never animate display or visibility on a clip, and never animate a video element itself: wrap it in a " +
                    "plain div and animate the wrapper",
                )
                .bullet(
                  "Load nothing from the network. The sandbox is offline, and a page that asks for a URL fails its check",
                )
                .bullet(
                  "Set every colour and font from tokens.css, with black and white besides. Make a lighter or darker " +
                    "shade with transparency, not a new colour",
                );
            },
          );
        })
        .subsection("How To Work", (subsection) => {
          subsection.orderedList("Work in this order", (steps) => {
            steps
              .bullet(
                "Read the composition-authoring skill, then the skills that cover what the brief asks for. Their " +
                  "starters and references save you from rediscovering what works",
              )
              .bullet(
                "Write the page. Time what appears to the words in words.json, so text lands as the speaker says it",
              )
              .bullet("Run vid check <id> and fix every error it reports")
              .bullet(
                "Run vid snap <id> --at with the moments that matter: partway through each entrance, the hold, and " +
                  "the exit. Look at the frames as a viewer would",
              )
              .bullet(
                "Fix what you see and look again, until the shot is one you would sign",
              )
              .bullet("Call submitShot");
          });

          subsection.unorderedList("While you work", (habits) => {
            habits
              .bullet(
                "Chain commands in one bash call, such as vid check <id> && vid snap <id> --at 0.4,1.2,2.5, to save steps",
              )
              .bullet(
                "Write only inside your shot's directory. Other shots are being built beside yours",
              )
              .bullet(
                "Look at frames before you hand in, every time. A page that passes its check can still look wrong",
              )
              .bullet(
                "The end of every tool result says how much time is used. Past the target, hand in what you have",
              );
          });
        })
        .subsection("Directions Come First", (subsection) => {
          subsection.text(
            "The requester's directions outrank every default in the skills and your own taste. When a direction " +
              "asks for every item on screen at once, they are all on screen at once. When it asks for text behind " +
              "the speaker, the text is behind the speaker. Meet the direction as written, then make it look good.",
          );
        })
        .subsection("Skills", (subsection) => {
          subsection.unorderedList("Read these with readSkill", (list) => {
            skillLines(skills).forEach((line) => list.bullet(line));
          });
        });
    });

    return renderer.render();
  }

  private prompt(
    { brief, references }: ShotOrder,
    { shot, page, words, tokens }: ShotMaterial,
    rows: LedgerRow[],
  ) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("shot", (shotSection) => {
      shotSection
        .subsection("Shot", (subsection) => {
          subsection.unorderedList(`Build the shot ${shot.id}`, (facts) => {
            facts
              .bullet(
                `It covers ${shot.start.toFixed(2)}s to ${shot.end.toFixed(2)}s of the video, and runs ${shot.duration}s`,
              )
              .bullet(
                `Its page is ${shot.width}x${shot.height} pixels at ${shot.fps} frames a second`,
              )
              .bullet(`Its layer is ${layerNote(shot)}`)
              .bullet(
                shot.matte
                  ? "It has a cutout of the speaker"
                  : "It has no cutout of the speaker yet",
              )
              .bullet(`Its page is ${shotFile(shot.id, "index.html")}`);
          });
        })
        .subsection("Brief", (subsection) => {
          subsection.text(brief);
        })
        .subsection("Directions", (subsection) => {
          if (rows.length === 0) {
            subsection.text(
              "The director tied none of the requester's directions to this shot. Follow the brief.",
            );

            return;
          }

          subsection.unorderedList(
            "The shot must meet these directions, given here in the requester's own words",
            (list) => {
              rows.forEach(({ id, words: asked, check }) =>
                list.bullet(`${id}: "${asked}". It is met when: ${check}`),
              );
            },
          );

          subsection.text(
            `Handing in runs this check, so run it yourself first: ${checkCommand(shot.id, rows)}`,
          );
        })
        .subsection("Files", (subsection) => {
          subsection
            .documents(
              "What is said during the shot, timed from its start, from words.json",
              "WORDS",
              "json",
              (list) => {
                list.document(words || "[]");
              },
            )
            .documents(
              "The project's design tokens, from tokens.css",
              "TOKENS",
              "css",
              (list) => {
                list.document(tokens);
              },
            )
            .documents(
              "The page as it stands, from index.html",
              "PAGE",
              "html",
              (list) => {
                list.document(page);
              },
            );
        });

      if (references.length > 0) {
        shotSection.subsection("References", (subsection) => {
          subsection
            .unorderedList(
              "The shot recreates what these files show. Read each, and look at a video with vid strip, before writing the page",
              (list) => {
                references.forEach((path) => list.bullet(path));
              },
            )
            .text(
              "Port their structure, sizes, colours and motion into the page as the recreating-ui skill describes, " +
                "rather than drawing a likeness from the brief alone.",
            );
        });
      }
    });

    return renderer.render();
  }
}

export const ShotServices = new Services();
