import { MarkdownPromptRenderer } from "@4arch/strompt";
import { computeUsageCostCents } from "@agentjam/lib-costs";
import { errorMessage } from "@agentjam/lib-errors";
import {
  cachedInstructions,
  clockNote,
  elapsedMs,
  pruneImages,
  resolvedPath,
  skillLines,
  startClock,
  timeIsUp,
  withCacheBreakpoint,
  type StepCount,
} from "@agentjam/lib-harness";
import type { IncomingTask } from "@agentjam/sdk";
import { generateText, stepCountIs, tool } from "ai";
import { posix } from "node:path";
import { BriefServices } from "../brief/services.js";
import type { LedgerChanges, LedgerRow } from "../brief/types.js";
import {
  amendLedger,
  assignShots,
  judgeRows,
  ledgerChanges,
  ledgerLines,
  placeLedger,
  reopenRows,
  themeLines,
  toLedger,
  unmetRows,
} from "../brief/utils.js";
import { CHECKPOINT_TIMEOUT_MS } from "../checkpoint/constants.js";
import { CraftServices } from "../craft/services.js";
import {
  MAX_EDIT_INPUT_BYTES,
  MAX_EDIT_INPUT_SECONDS,
} from "../editing/constants.js";
import type {
  EditContext,
  EditSource,
  SourceFootage,
} from "../editing/types.js";
import type { EditInput } from "../followUp/types.js";
import { GuidanceServices } from "../guidance/services.js";
import type { GuidanceDocument } from "../guidance/types.js";
import { NarrationServices } from "../narration/services.js";
import { ReviewServices } from "../review/services.js";
import type { CraftFinding } from "../review/types.js";
import { SandboxServices } from "../sandbox/services.js";
import type { Workspace } from "../sandbox/types.js";
import { ShotServices } from "../shot/services.js";
import type { ShotOrder } from "../shot/types.js";
import { PROJECT_DIR } from "../toolbox/constants.js";
import { ToolboxServices } from "../toolbox/services.js";
import { StudioCommands } from "./commands.js";
import {
  CAPTIONS_FILE,
  MAX_ASKS,
  MAX_DIRECTOR_NUDGES,
  MAX_DIRECTOR_STEPS,
  MAX_FINISH_REFUSALS,
  MEDIA_DIR,
  REFERENCE_DIR,
  STORYBOARD_FILE,
  TOKENS_FILE,
  VOICE_DIR,
} from "./constants.js";
import {
  askInputSchema,
  buildShotsInputSchema,
  finishInputSchema,
  speakInputSchema,
  type AskInput,
  type Base,
  type FinishInput,
  type Gate,
  type OpenedWorkspace,
  type Opening,
  type ReviewRound,
  type SavedSession,
  type Session,
  type StageSeconds,
  type StudioEdit,
} from "./types.js";
import {
  askFileType,
  changedShots,
  clipFile,
  describeOpeningStep,
  editBudget,
  elsewhereSeconds,
  emptyStages,
  footageOf,
  getFootageKind,
  latestOutcomes,
  outcomeLines,
  resumedClock,
  savedSession,
  timed,
  toReviewedClip,
} from "./utils.js";

const TIME_UP =
  "Time is up. Call finish now with what you have, naming the directions the edit doesn't meet.";

class Services {
  /**
   * Edits a video as a coding problem. The footage is read in the sandbox while a model reads the
   * instructions and every attached document into a requirement ledger. A director model then
   * works in the sandbox through tools: it decides the cut and the look, writes a storyboard, and
   * hands every shot to builders that write HTML compositions side by side, look at their own
   * frames and render them. The director assembles the video, and it is finished once it measures
   * clean and a blind reviewer, shown frames of it beside each direction, finds every direction met.
   * Every tool result carries the edit's clock, and at its ceiling the edit is delivered as it stands.
   *
   * Precondition: `ExplainerServices.isConfigured()` is true.
   *
   * Postcondition: every model call, voiceover and second the sandbox ran has been billed to the
   * context's task, and the video, or the clips clips.json cut it into, has been delivered to the task. Once the edit's project went out
   * too, its sandbox is kept for a follow-up to take over. Otherwise the sandbox has been shut down,
   * even if the edit failed, unless the task moved to another session of the agent.
   *
   * @param source The video and the documents the requester attached.
   * @param input The requester's instructions.
   * @param context The models and task to edit with.
   * @return The storyboard the edit followed, its captions when it wrote them and has no clips, and its report.
   * @throws {Error} If the video is too large or long, or can't be read or assembled.
   */
  public async editVideo(
    source: EditSource,
    input: EditInput,
    context: EditContext,
  ): Promise<StudioEdit> {
    const { task } = context;
    const { footage } = source;
    const startedAt = Date.now();

    if (
      footage.kind === "video" &&
      (footage.video.size ?? 0) > MAX_EDIT_INPUT_BYTES
    ) {
      throw new Error(
        `${footage.video.name} is ${footage.video.size} bytes, over the ${MAX_EDIT_INPUT_BYTES} byte limit for edits`,
      );
    }

    const { workspace, saved, adopted } = await this.openWorkspace(
      task,
      source,
    );

    try {
      const session = saved
        ? await this.resumed(saved, input, context, workspace)
        : await this.started(
            source,
            input,
            context,
            workspace,
            adopted,
            startedAt,
          );

      await this.direct(session);

      return await this.deliver(session);
    } finally {
      await SandboxServices.release(workspace, task, (kept) =>
        StudioCommands.forgetSession(kept),
      );
    }
  }

  private async openWorkspace(
    task: IncomingTask,
    { follows }: EditSource,
  ): Promise<OpenedWorkspace> {
    const { workspace, origin } = await task.step(
      "Starting the editing sandbox",
      () => SandboxServices.forTask(task, follows?.taskId ?? false),
      { done: "Started the editing sandbox" },
    );

    if (origin !== "reopened")
      return { workspace, saved: undefined, adopted: origin === "adopted" };

    const saved = await StudioCommands.loadSession(workspace);

    await SandboxServices.carryOver(workspace, saved?.sandboxSeconds ?? 0);

    return { workspace, saved, adopted: false };
  }

  private async started(
    source: EditSource,
    input: EditInput,
    context: EditContext,
    workspace: Workspace,
    adopted: boolean,
    startedAt: number,
  ): Promise<Session> {
    const { task } = context;
    const stages = emptyStages();
    const documents = await GuidanceServices.read(source.guidance);
    const step = describeOpeningStep(source.footage);

    const opening = await task.step(
      adopted ? "Opening the earlier edit where it left off" : step.title,
      () =>
        this.opened(
          source,
          input,
          context,
          workspace,
          adopted,
          documents,
          stages,
        ),
      {
        done: adopted ? "Opened the earlier edit where it left off" : step.done,
      },
    );

    const { base, ledger, followUp, retired, reviewed } = opening;

    const session: Session = {
      input,
      context,
      workspace,
      clock: startClock(
        editBudget(base.sourceDuration),
        context.models.script,
        startedAt,
      ),
      skills: await CraftServices.skills(),
      documents: documents.map(({ name }) => name),
      followUp,
      retired,
      read: [],
      ledger,
      outcomes: [],
      stages,
      messages: [],
      directorSteps: 0,
      nudges: 0,
      refusals: 0,
      reviewed,
      reviews: [],
      asks: [],
      finish: undefined,
    };

    session.messages = [
      { role: "user", content: this.prompt(session, opening) },
    ];

    await StudioCommands.writeLedger(workspace, ledger);

    if (!followUp) await StudioCommands.writeTokens(workspace, ledger);

    await this.save(session);

    await task.update(
      followUp
        ? `Opened the earlier edit, with ${ledger.rows.length} directions to meet`
        : `Found ${ledger.rows.length} directions to meet`,
    );

    return session;
  }

  /**
   * Reads what an edit starts from. A new edit reads the footage, or makes the blank canvas it is
   * built on, while a model reads the request into a ledger. A follow-up starts from the earlier
   * edit's project, either in the sandbox that edit was kept in or laid over the footage read again,
   * and has the model read the new request into what it changes of that edit's ledger, whose rows
   * keep their verdicts until their shots change. Either way the requester's images join the
   * project's media, and the files they sent to build from its references.
   *
   * @param source The footage, files and project the requester sent, and the edit it follows up on.
   * @param input The requester's instructions.
   * @param context The models and task to edit with.
   * @param workspace The task's workspace.
   * @param adopted Whether the workspace is the sandbox the earlier edit was kept in.
   * @param documents The documents the requester attached, read for the model.
   * @param stages The edit's stage timings, which the ingest and the brief add to.
   * @return The base, the ledger, the attached files' paths in the project, whether the edit is a
   * follow-up, the rows a follow-up withdrew, and the assembly the ledger was last judged from.
   */
  private async opened(
    source: EditSource,
    input: EditInput,
    context: EditContext,
    workspace: Workspace,
    adopted: boolean,
    documents: GuidanceDocument[],
    stages: StageSeconds,
  ): Promise<Opening> {
    const { task } = context;
    const { instructions } = input;
    const { project, follows } = source;

    const ingest = () =>
      timed(stages, "ingest", () =>
        StudioCommands.ingest(workspace, source.footage, project, task.signal),
      );

    const read = () =>
      timed(stages, "brief", () =>
        BriefServices.read(
          instructions,
          documents,
          source.footage.kind,
          context,
        ),
      );

    const save = async () => ({
      media: await StudioCommands.saveFiles(
        workspace,
        source.images,
        MEDIA_DIR,
      ),
      ...(await StudioCommands.saveReferences(
        workspace,
        source.references,
        task.signal,
      )),
    });

    if (project === undefined) {
      const [base, brief] = await Promise.all([ingest(), read()]);

      this.checkLength(source.footage, base);

      return {
        base,
        ledger: toLedger(instructions, brief, footageOf(base)),
        ...(await save()),
        followUp: false,
        retired: [],
        reviewed: undefined,
      };
    }

    if (!adopted) this.checkLength(source.footage, await ingest());

    const reviewed = await timed(stages, "ingest", () =>
      adopted
        ? StudioCommands.reuse(workspace)
        : task.step(
            "Opening the earlier edit",
            () => StudioCommands.unpack(workspace, follows?.video, task.signal),
            { done: "Opened the earlier edit" },
          ),
    );

    const base = await StudioCommands.base(workspace);
    const footage = footageOf(base);
    const earlier = await StudioCommands.ledger(workspace);
    const saved = await save();

    if (earlier === undefined) {
      return {
        base,
        ledger: toLedger(instructions, await read(), footage),
        ...saved,
        followUp: true,
        retired: [],
        reviewed,
      };
    }

    const amendment = await timed(stages, "brief", () =>
      BriefServices.amend(
        earlier,
        instructions,
        undefined,
        documents,
        getFootageKind(base),
        context,
      ),
    );

    const amended = {
      ...amendLedger(earlier, amendment, footage),
      instructions,
    };

    const { retired } = ledgerChanges(earlier, amended);

    return {
      base,
      // WARNING: without the earlier edit's video to compare with, no earlier verdict can be trusted.
      ledger: reviewed === undefined ? reopenRows(amended, [], true) : amended,
      ...saved,
      followUp: true,
      retired: retired.map(({ id, words }) => ({ id, words })),
      reviewed,
    };
  }

  private checkLength(footage: SourceFootage, { sourceDuration }: Base) {
    if (sourceDuration > MAX_EDIT_INPUT_SECONDS) {
      const name = footage.kind === "video" ? footage.video.name : "The canvas";

      throw new Error(
        `${name} runs ${sourceDuration}s, over the ${MAX_EDIT_INPUT_SECONDS}s limit for edits`,
      );
    }
  }

  private async resumed(
    saved: SavedSession,
    input: EditInput,
    context: EditContext,
    workspace: Workspace,
  ): Promise<Session> {
    const base = await StudioCommands.base(workspace);

    await context.task.update(
      "Picking the edit up where the interrupted attempt left off",
    );

    return {
      input,
      context,
      workspace,
      clock: resumedClock(base.sourceDuration, context.models.script, saved),
      skills: await CraftServices.skills(),
      documents: saved.documents,
      followUp: saved.followUp,
      retired: saved.retired,
      read: saved.read,
      ledger: saved.ledger,
      outcomes: saved.outcomes,
      stages: saved.stages,
      messages: [
        ...saved.messages,
        { role: "user", content: this.resumeNote() },
      ],
      directorSteps: saved.directorSteps,
      nudges: saved.nudges,
      refusals: saved.refusals,
      reviewed: saved.reviewed ?? undefined,
      reviews: saved.reviews,
      asks: saved.asks,
      finish: undefined,
    };
  }

  private save(session: Session) {
    return StudioCommands.saveSession(session.workspace, savedSession(session));
  }

  private async direct(session: Session) {
    const { context, clock, stages } = session;
    const { models, task } = context;

    const steps: StepCount = {
      used: session.directorSteps,
      max: MAX_DIRECTOR_STEPS,
    };

    const tools = this.tools(session, steps);
    const startedAt = Date.now();

    const before = {
      direct: stages.direct,
      elsewhere: elsewhereSeconds(stages),
    };

    const record = () => {
      const elsewhere = elsewhereSeconds(stages) - before.elsewhere;

      session.directorSteps = steps.used;

      stages.direct = Math.max(
        0,
        Math.round(
          (before.direct + (Date.now() - startedAt) / 1000 - elsewhere) * 10,
        ) / 10,
      );
    };

    while (
      session.finish === undefined &&
      session.nudges <= MAX_DIRECTOR_NUDGES &&
      steps.used < steps.max
    ) {
      const taken = steps.used;

      await generateText({
        model: models.script,
        instructions: cachedInstructions(this.instructions(session)),
        messages: session.messages,
        tools,
        abortSignal: task.signal,
        stopWhen: [
          () => session.finish !== undefined,
          stepCountIs(steps.max - taken),
        ],
        prepareStep: ({ stepNumber, messages: sent }) => {
          steps.used = taken + stepNumber + 1;
          session.messages = withCacheBreakpoint(pruneImages(sent));

          return { messages: session.messages };
        },
        onStepEnd: async (step) => {
          const costCents = computeUsageCostCents(models.script, step.usage);

          task.incrementCost(costCents);
          clock.spentCents += costCents;
          // INVARIANT: a step's response holds only that step's messages, so the conversation is
          // what the step was sent followed by what it answered.
          session.messages = [...session.messages, ...step.response.messages];

          record();
          await this.save(session);
        },
      });

      if (session.finish === undefined) {
        session.nudges += 1;

        session.messages = [
          ...session.messages,
          { role: "user", content: this.nudge() },
        ];
      }
    }

    if (session.finish === undefined) {
      await this.finish(
        session,
        {
          summary: "The edit ran out of steps before its director finished it.",
          unmet: [],
        },
        true,
      );
    }

    record();
  }

  private tools(session: Session, steps: StepCount) {
    const { context, workspace, clock, skills, read, input } = session;

    const noted = (message: string) => `${message}\n${clockNote(clock, steps)}`;

    const ask = tool({
      description:
        "Asks the requester a question and waits for their reply, sending the files you name with it. Their " +
        "reply comes back to you, and what it asks for is read into the ledger. The sandbox is paused and the " +
        "edit's clock stops while you wait, so call it on its own, with nothing else in the same step.",
      inputSchema: askInputSchema,
      execute: async (asked) =>
        noted(timeIsUp(clock) ? TIME_UP : await this.ask(session, asked)),
    });

    return {
      ...(MAX_ASKS[input.checkpoints] > 0 ? { ask } : {}),
      ...ToolboxServices.tools({
        workspace,
        signal: context.task.signal,
        clock,
        steps,
        skills,
        read,
        scope: undefined,
        closingTool: "finish",
      }),
      buildShots: tool({
        description:
          "Hands shots to builders, who each write one shot's page, look at its frames and render it. The " +
          "builders work side by side, so pass every shot that is ready in one call. Each shot must already " +
          "exist, made with vid new. Returns what each builder made.",
        inputSchema: buildShotsInputSchema,
        execute: async ({ shots }) =>
          noted(
            timeIsUp(clock) ? TIME_UP : await this.buildShots(session, shots),
          ),
      }),
      speak: tool({
        description:
          "Speaks lines of new narration with a text-to-speech voice and saves each as a WAV in the project, " +
          "returning how long each runs. Place a clip in the video by adding it to timeline.json.",
        inputSchema: speakInputSchema,
        execute: async ({ lines }) =>
          noted(timeIsUp(clock) ? TIME_UP : await this.speak(session, lines)),
      }),
      finish: tool({
        description:
          "Finishes the edit: assembles the video from the base and every shot's render, measures it, and has " +
          "a reviewer who sees only the video judge it against each direction. What is found wrong comes back " +
          "to you to fix; otherwise the video is delivered.",
        inputSchema: finishInputSchema,
        execute: async (finishing) =>
          noted(await this.finish(session, finishing, false)),
      }),
    };
  }

  private async buildShots(session: Session, orders: ShotOrder[]) {
    const { context, workspace, clock, skills, read, stages } = session;

    const placed = placeLedger(
      session.ledger,
      footageOf(await StudioCommands.base(workspace)),
    );

    const known = placed.rows.map(({ id }) => id);

    const unknown = [
      ...new Set(orders.flatMap(({ directions }) => directions)),
    ].filter((id) => !known.includes(id));

    const repeated = orders
      .map(({ id }) => id)
      .filter((id, index, ids) => ids.indexOf(id) !== index);

    if (unknown.length > 0) {
      return `Nothing was built: the ledger has no direction ${unknown.join(", ")}. Its directions are ${known.join(", ") || "none"}.`;
    }

    if (repeated.length > 0)
      return `Nothing was built: ${repeated.join(", ")} is listed more than once.`;

    const missing = await StudioCommands.findMissingReferences(
      workspace,
      orders.flatMap(({ references }) => references),
    );

    if (missing.length > 0) {
      return (
        `Nothing was built: ${missing.join(", ")} isn't a file in ${REFERENCE_DIR}/. List only the files ` +
        `there, which ls ${REFERENCE_DIR} shows.`
      );
    }

    session.ledger = assignShots(placed, orders);

    await StudioCommands.writeLedger(workspace, session.ledger);

    const built = await timed(stages, "build", () =>
      ShotServices.buildAll(orders, {
        ...context,
        workspace,
        clock,
        skills,
        read,
        ledger: session.ledger,
      }),
    );

    session.outcomes = latestOutcomes(session.outcomes, built);

    return [
      `The builders are done with ${built.length} ${built.length === 1 ? "shot" : "shots"}:`,
      ...outcomeLines(built),
      "Look at any of them with vid snap <id> --frames 6, and send back the ones that miss with what to change.",
    ].join("\n");
  }

  private async speak(
    { context, workspace }: Session,
    lines: { name: string; text: string }[],
  ) {
    const clips = await NarrationServices.speak(
      lines.map(({ name, text }) => ({ id: name, text })),
      context.task,
      context.task.signal,
    );

    const paths = await StudioCommands.saveVoices(workspace, clips);

    return [
      ...clips.map(
        ({ durationSeconds }, index) =>
          `${paths[index]}: ${durationSeconds.toFixed(2)}s`,
      ),
      `Place a clip by adding {"file": "${VOICE_DIR}/<name>.wav", "at": <seconds of the video>, "gain": 0} to "audio" in ` +
        "timeline.json. The gain is in dB, where 0 leaves the clip as loud as it was spoken.",
    ].join("\n");
  }

  private async finish(
    session: Session,
    { summary, unmet }: FinishInput,
    outOfSteps: boolean,
  ) {
    const { context, workspace, clock, stages } = session;
    const { task } = context;

    const forced =
      outOfSteps || timeIsUp(clock) || session.refusals >= MAX_FINISH_REFUSALS;

    const assembled = await task.step(
      "Assembling the edit",
      async (update) => {
        const result = await timed(stages, "assemble", () =>
          StudioCommands.assemble(workspace, forced, task.signal),
        );

        if (!result.ok) await update.fail("The edit couldn't be assembled");

        return result;
      },
      { done: "Assembled the edit" },
    );

    if (!assembled.ok && forced)
      throw new Error(`The edit couldn't be assembled: ${assembled.output}`);

    if (!assembled.ok) {
      session.refusals += 1;

      return `The edit couldn't be assembled, so it isn't finished. Fix this, then call finish again.\n${assembled.output}`;
    }

    const gate = await timed(stages, "assemble", () =>
      StudioCommands.gate(workspace, task.signal),
    );

    const problems = gate?.problems ?? [];

    if (problems.length > 0 && !forced) {
      session.refusals += 1;

      return [
        "The edit isn't finished. Fix what the measurements found, then call finish again:",
        ...problems.map((problem) => `- ${problem}`),
      ].join("\n");
    }

    const round = await timed(stages, "review", () =>
      this.review(session, gate),
    );

    const failing =
      round === undefined || round.error !== null
        ? []
        : unmetRows(session.ledger);

    const mistakes = round?.craft.filter(({ broken }) => broken) ?? [];

    const firstLook =
      session.reviews.length === 1 && elapsedMs(clock) < clock.targetMs;

    if (!forced && (failing.length > 0 || (firstLook && mistakes.length > 0))) {
      session.refusals += 1;

      return this.refusal(
        failing,
        round?.craft ?? [],
        MAX_FINISH_REFUSALS - session.refusals,
      );
    }

    session.finish = { summary, unmet, gate, forced };

    return "The edit is finished and is being delivered.";
  }

  /**
   * Judges the ledger against the video as it was just assembled. Rows whose shots, cut or sound
   * changed since they were judged are reopened, and every row that isn't passing is put before a
   * blind reviewer with frames of its moment. A review that can't run is recorded and holds nothing back.
   *
   * Postcondition: the ledger holds each judged row's verdict with what the reviewer saw, and is
   * written to the project.
   *
   * @param session The edit.
   * @param gate What was measured of the assembled video.
   * @return The round, or undefined when every row already passes.
   */
  private async review(
    session: Session,
    gate: Gate | undefined,
  ): Promise<ReviewRound | undefined> {
    const { context, workspace, clock, input } = session;
    const { task } = context;

    const [base, assembly] = await Promise.all([
      StudioCommands.base(workspace),
      StudioCommands.assembly(workspace),
    ]);

    const footageChanged =
      session.reviewed !== undefined &&
      session.reviewed.footage !== assembly.footage;

    session.ledger = reopenRows(
      placeLedger(session.ledger, footageOf(base)),
      changedShots(session.reviewed, assembly),
      footageChanged,
    );

    const rows = unmetRows(session.ledger);

    if (rows.length === 0) return undefined;

    const directions = `${rows.length} ${rows.length === 1 ? "direction" : "directions"}`;

    const round: ReviewRound = {
      judged: rows.map(({ id }) => id),
      failed: [],
      craft: [],
      error: null,
    };

    await task.step(
      `Checking the edit against ${directions}`,
      async (update) => {
        try {
          const { findings, craft } = await ReviewServices.review(
            {
              rows,
              shots: assembly.shots,
              video: {
                durationSeconds: gate?.durationSeconds ?? base.duration,
                sourceSeconds: base.sourceDuration,
                keep: base.keep,
                words: base.words,
                loudnessLufs: gate?.loudness.integratedLufs ?? null,
                hasCaptionsFile:
                  (await StudioCommands.text(workspace, CAPTIONS_FILE)) !==
                  undefined,
                addedAudio: assembly.audio,
                maxDurationSeconds: input.maxDurationSeconds,
                tokens:
                  (await StudioCommands.text(workspace, TOKENS_FILE)) ?? "",
                clips: await Promise.all(
                  assembly.clips.map(async (clip) =>
                    toReviewedClip(
                      clip,
                      gate,
                      await StudioCommands.exists(
                        workspace,
                        clipFile(clip.name, "srt"),
                      ),
                    ),
                  ),
                ),
              },
            },
            workspace,
            context,
            clock,
          );

          session.ledger = judgeRows(session.ledger, findings);
          session.reviewed = assembly;

          round.failed = findings
            .filter(({ pass }) => !pass)
            .map(({ id }) => id);

          round.craft = craft;
        } catch (error) {
          if (task.signal.aborted) throw error;

          round.error = errorMessage(error);
          await update.fail("The edit couldn't be checked");
        }
      },
      { done: `Checked the edit against ${directions}` },
    );

    session.reviews.push(round);
    await StudioCommands.writeLedger(workspace, session.ledger);

    return round;
  }

  private refusal(
    failing: LedgerRow[],
    craft: CraftFinding[],
    refusalsLeft: number,
  ) {
    const renderer = new MarkdownPromptRenderer();
    const mistakes = craft.filter(({ broken }) => broken);
    const taste = craft.filter(({ broken }) => !broken);

    renderer.section("review", (reviewSection) => {
      reviewSection
        .subsection("Not Finished", (subsection) => {
          subsection.text(
            "The edit isn't finished. A reviewer who saw only the finished video and the requester's words judged " +
              "it, and brief.json now holds each direction's verdict with what the reviewer saw.",
          );

          if (failing.length > 0) {
            subsection.unorderedList("These directions are not met", (list) => {
              failing.forEach(({ id, words, note, shots }) =>
                list.bullet(
                  `${id} "${words}": ${note ?? "the reviewer gave no verdict"} ` +
                    (shots.length > 0
                      ? `Its shots: ${shots.join(", ")}`
                      : "No shot carries it"),
                ),
              );
            });
          }

          if (mistakes.length > 0) {
            subsection.unorderedList(
              "These look like mistakes, so fix them too",
              (list) => {
                mistakes.forEach(({ where, issue }) =>
                  list.bullet(`At ${where}: ${issue}`),
                );
              },
            );
          }

          if (taste.length > 0) {
            subsection.unorderedList(
              "These are worth a look only if time allows",
              (list) => {
                taste.forEach(({ where, issue }) =>
                  list.bullet(`At ${where}: ${issue}`),
                );
              },
            );
          }
        })
        .subsection("What To Do", (subsection) => {
          subsection.text(
            "Look at the frames yourself where a verdict surprises you. Then send every shot that misses back to " +
              "its builder in one buildShots call, saying exactly what to change, or fix a treatment of the whole " +
              "video yourself, and call finish again. " +
              (refusalsLeft > 0
                ? `finish can be refused ${refusalsLeft} more ${refusalsLeft === 1 ? "time" : "times"} before the edit is delivered as it stands.`
                : "The next finish delivers the edit as it stands."),
          );
        });
    });

    return renderer.render();
  }

  private async deliver(session: Session): Promise<StudioEdit> {
    const { context, workspace, clock, ledger, stages } = session;
    const finish = session.finish!;

    const [base, { clips }] = await Promise.all([
      StudioCommands.base(workspace),
      StudioCommands.assembly(workspace),
    ]);

    // WARNING: the outputs go out first, the video or its clips next and the project last, since a recap lists
    // the newest artifacts first and a follow-up's recap leaves out those past the platform's limit on files.
    await SandboxServices.deliverOutputs(workspace, context.task);
    await StudioCommands.deliverVideos(workspace, clips, context.task);

    const project = await StudioCommands.deliverProject(
      workspace,
      session.messages,
      context.task,
    );

    return {
      storyboard:
        (await StudioCommands.text(workspace, STORYBOARD_FILE)) ??
        "The director wrote no storyboard.",
      captions:
        clips.length > 0
          ? undefined
          : await StudioCommands.text(workspace, CAPTIONS_FILE),
      quality: {
        source: {
          durationSeconds: base.sourceDuration,
          width: base.width,
          height: base.height,
          hasAudio: base.hasAudio,
          canvas: base.canvas,
        },
        base: { durationSeconds: base.duration, keep: base.keep },
        guidance: { documents: session.documents },
        followUp: session.followUp,
        theme: ledger.theme,
        summary: finish.summary,
        directions: {
          total: ledger.rows.length,
          met: ledger.rows.filter(({ verdict }) => verdict === "pass").length,
        },
        ledger: ledger.rows,
        retired: session.retired,
        unmet: finish.unmet,
        reviews: session.reviews,
        asks: session.asks,
        shots: session.outcomes,
        clips,
        gate: finish.gate,
        budget: {
          targetSeconds: clock.targetMs / 1000,
          ceilingSeconds: clock.ceilingMs / 1000,
          usedSeconds: Math.round(elapsedMs(clock) / 1000),
          reachedCeiling: timeIsUp(clock),
          directorSteps: session.directorSteps,
          modelCostCents: Math.round(clock.spentCents),
        },
        stages,
        skills: session.read,
        project,
      },
    };
  }

  /**
   * Puts a question to the requester for the director, with files of the project, and waits for
   * their reply with the sandbox paused and the edit's clock stopped. What the reply asks for is
   * read into the ledger, so the edit is held to it.
   *
   * @param session The edit.
   * @param input The question and the files to send with it.
   * @return What to tell the director: the reply and what it changed, or why nothing was asked.
   */
  private async ask(session: Session, { question, files }: AskInput) {
    const { context, workspace, clock, stages, input } = session;
    const { task } = context;

    if (session.asks.length >= MAX_ASKS[input.checkpoints]) {
      return "You have asked as often as this edit allows. Decide it yourself, and say what you decided in notes.md.";
    }

    const paths = files.map((file) =>
      resolvedPath(file, PROJECT_DIR, PROJECT_DIR),
    );

    const unsendable = files.filter(
      (file, index) =>
        paths[index] === undefined || askFileType(file) === undefined,
    );

    if (unsendable.length > 0) {
      return `Nothing was asked: ${unsendable.join(", ")} can't be sent. Send text, images or MP4 videos from the project.`;
    }

    try {
      for (const path of paths) {
        const file = posix.relative(PROJECT_DIR, path!);

        await SandboxServices.deliverFile(
          workspace,
          `project/${file}`,
          { name: posix.basename(file), mimeType: askFileType(file)! },
          task,
        );
      }
    } catch (error) {
      if (task.signal.aborted) throw error;

      return `Nothing was asked, because a file couldn't be sent: ${errorMessage(error)}`;
    }

    const startedAt = Date.now();

    const reply = await task.step(
      "Waiting for your reply",
      async (update) => {
        const answer = await timed(stages, "waiting", () =>
          SandboxServices.whilePaused(workspace, task.signal, () =>
            this.reply(task, question),
          ),
        );

        if (answer === null) {
          await update.complete(
            "No reply came, so the edit goes on without one",
          );
        }

        return answer;
      },
      { done: "Got your reply" },
    );

    clock.pausedMs += Date.now() - startedAt;

    const changes =
      reply === null
        ? { added: [], retired: [] }
        : await this.amended(session, question, reply);

    session.retired.push(
      ...changes.retired.map(({ id, words }) => ({ id, words })),
    );

    session.asks.push({
      question,
      files,
      reply,
      added: changes.added.map(({ id }) => id),
      retired: changes.retired.map(({ id }) => id),
    });

    return this.replyNote(reply, changes);
  }

  private async reply(task: IncomingTask, question: string) {
    const reply = await task.sendWithDefault(
      this.question(question),
      CHECKPOINT_TIMEOUT_MS,
      null,
    );

    return reply?.text ?? null;
  }

  private async amended(
    session: Session,
    question: string,
    reply: string,
  ): Promise<LedgerChanges> {
    const { context, workspace } = session;
    const base = await StudioCommands.base(workspace);
    const footage = footageOf(base);
    const before = placeLedger(session.ledger, footage);

    try {
      session.ledger = amendLedger(
        before,
        await BriefServices.amend(
          before,
          reply,
          question,
          [],
          getFootageKind(base),
          context,
        ),
        footage,
      );
    } catch (error) {
      if (context.task.signal.aborted) throw error;

      return { added: [], retired: [] };
    }

    await StudioCommands.writeLedger(workspace, session.ledger);

    return ledgerChanges(before, session.ledger);
  }

  private question(question: string) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("question", (questionSection) => {
      questionSection
        .subsection("Question", (subsection) => {
          subsection.text(question);
        })
        .subsection("How To Reply", (subsection) => {
          subsection.text(
            "Reply in your own words: say to go ahead, or what to change. Without a reply within " +
              `${CHECKPOINT_TIMEOUT_MS / 60_000} minutes, I'll go on as planned.`,
          );
        });
    });

    return renderer.render();
  }

  private replyNote(reply: string | null, { added, retired }: LedgerChanges) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("reply", (replySection) => {
      replySection.subsection("Reply", (subsection) => {
        if (reply === null) {
          subsection.text(
            `The requester didn't reply within ${CHECKPOINT_TIMEOUT_MS / 60_000} minutes. Go on as you planned.`,
          );

          return;
        }

        subsection.text(`The requester replied: ${reply}`);
      });

      if (reply === null) return;

      replySection.subsection("Ledger", (subsection) => {
        if (added.length === 0 && retired.length === 0) {
          subsection.text(
            "Their reply added no direction to the ledger and withdrew none.",
          );

          return;
        }

        if (added.length > 0) {
          subsection.unorderedList(
            "Their reply added these directions, which the edit is now held to",
            (list) => {
              ledgerLines({ rows: added }).forEach((line) => list.bullet(line));
            },
          );
        }

        if (retired.length > 0) {
          subsection.unorderedList(
            "Their reply withdrew these directions, so leave out what would meet them",
            (list) => {
              retired.forEach(({ id, words }) =>
                list.bullet(`${id} "${words}"`),
              );
            },
          );
        }

        subsection.text(
          "brief.json holds the ledger as it now stands. Bring storyboard.md, and tokens.css if the look changed, in line with it.",
        );
      });
    });

    return renderer.render();
  }

  private resumeNote() {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("resumed", (resumedSection) => {
      resumedSection.subsection("Picked Up Again", (subsection) => {
        subsection.text(
          "The edit was interrupted here and has been picked up again in the same sandbox. Everything written to " +
            "the project is still there, but whatever was running stopped: a builder that hadn't handed its shot in, a " +
            "render, an assembly. The frame sheets shown earlier are gone from this conversation. Run vid status " +
            "to see where each shot stands, then carry on, building again only the shots that aren't rendered.",
        );
      });
    });

    return renderer.render();
  }

  private nudge() {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("reminder", (reminderSection) => {
      reminderSection.subsection("Not Finished", (subsection) => {
        subsection.text(
          "You stopped without calling finish, so nothing has been delivered. Carry on with the edit, or call " +
            "finish with what you have, naming the directions it doesn't meet.",
        );
      });
    });

    return renderer.render();
  }

  private instructions({ skills, clock, input }: Session) {
    const renderer = new MarkdownPromptRenderer();
    const target = Math.round(clock.targetMs / 60_000);
    const ceiling = Math.round(clock.ceilingMs / 60_000);
    const asks = MAX_ASKS[input.checkpoints];

    renderer.section("task", (taskSection) => {
      taskSection
        .subsection("Introduction", (subsection) => {
          subsection
            .text(
              "You are the editor and director of a video edit. A requester sent footage of someone speaking, or " +
                "asked for a video made from nothing on a blank canvas, with instructions and perhaps a brief, a " +
                "script, images or code to build from. You deliver the video they asked for, at the standard of a " +
                "professional motion designer: timed to the words or the beat, on brand, composed, and alive.",
            )
            .text(
              "You work in a sandbox through tools, the way an engineer works in a repository. Footage is cut with " +
                "command-line tools. Every graphic is an HTML page that is rendered frame by frame, so anything a " +
                "browser can draw and animate is available to you. You decide the cut, the look and the storyboard, " +
                "builders make the shots from your briefs, and you assemble, look and finish.",
            );
        })
        .subsection("The Ledger", (subsection) => {
          subsection
            .text(
              "brief.json holds the requirement ledger: every direction the requester gave, in their own words, " +
                "with an id, what must be visible for it to be met, and where in the video it applies. The edit is " +
                "judged against it one direction at a time, and it is finished when every direction is met.",
            )
            .text(
              "When you call finish, a reviewer who knows nothing of how the edit was made is shown each direction " +
                "beside frames of the finished video at its moment, and says whether the video does it. finish is " +
                "refused while a direction isn't met, and each verdict is written into brief.json with what the " +
                "reviewer saw.",
            )
            .unorderedList("Hold to it", (rules) => {
              rules
                .bullet(
                  "A direction outranks every default in the skills and your own taste. If the requester asks for " +
                    "six labels on screen at once or a four-word title behind the speaker, that is what the video shows",
                )
                .bullet(
                  "Carry every direction: in a shot, or in a treatment of the whole video such as captions, the cut or the sound",
                )
                .bullet(
                  'A direction whose place is "not placed" has no moment yet. Find where it belongs with vid words ' +
                    "and give it to the shot that covers that moment",
                )
                .bullet(
                  "Use the theme's colours exactly, and only them. vid check rejects a shot that uses any other",
                );
            });
        })
        .subsection("The Project", (subsection) => {
          subsection.unorderedList(
            "Commands run in the project directory, which holds",
            (files) => {
              files
                .bullet(
                  "brief.json: the ledger, the theme and the script's lines. The agent keeps it up to date, so don't edit it",
                )
                .bullet(
                  "tokens.css: the design tokens every shot links, started from the theme. Complete it before making shots",
                )
                .bullet("storyboard.md: your shot list, which you write")
                .bullet(
                  "notes.md: decisions worth keeping, such as why a take was cut",
                )
                .bullet(
                  'timeline.json: sound laid over the video, as {"audio": [{"file", "at", "gain"}]}, with at in ' +
                    "seconds of the video and gain in dB",
                )
                .bullet(
                  "media/: the requester's images and the files you add, and shots/<id>/: one directory per shot",
                )
                .bullet(
                  "reference/: code, markup and recordings the requester sent to build from, as they sent them. Don't edit them",
                )
                .bullet(
                  "clips.json: the clips delivered in place of the whole video, when the requester asks for clips " +
                    "such as a vertical teaser. Leave it out for one video. The editing-workflow skill's clips " +
                    "reference covers it",
                )
                .bullet(
                  "out/: final.mp4, the clips cut from it in clips/, captions.srt and the frame sheets you make",
                );
            },
          );

          subsection.text(SandboxServices.outputsGuide());
        })
        .subsection("Tools Of The Trade", (subsection) => {
          subsection.unorderedList(
            "vid is the studio's command line. Run vid <command> --help for its options",
            (commands) => {
              commands
                .bullet(
                  "vid status: the base, the shots and how far each has got",
                )
                .bullet(
                  'vid words [--from S --to S] [--find "phrase"]: what is said and when',
                )
                .bullet(
                  "vid strip base --from S --to S --frames N: a sheet of frames of the footage, shown to you",
                )
                .bullet(
                  'vid cut --keep "0-12.4,15.1-80": rebuild the base from spans of the source, to drop retakes and dead ' +
                    "air. Every time after that is in seconds of the base, so cut before making shots",
                )
                .bullet(
                  "vid new <id> --start S --end S [--starter skill/name] [--overlay] [--clip name]: make a shot over a " +
                    "span. A full shot replaces its span and can put graphics behind the speaker; an overlay is laid " +
                    "on top. With --keep-page, a shot that exists is moved onto the span and keeps its page. With " +
                    "--clip <name>, the shot is laid over that clip alone, at the clip's size",
                )
                .bullet(
                  "vid matte <id> and vid plate <id> --name N --blur R --dim D [--subject]: the speaker's cutout, and treated footage",
                )
                .bullet(
                  "vid check <id>, vid snap <id> --at S,S or --frames N, vid render <id>: check, look at and render a shot",
                )
                .bullet(
                  "vid captions: write out/captions.srt from the words. Captions burned into the picture are overlay " +
                    "shots, covered by the kinetic-type skill",
                )
                .bullet(
                  "vid assemble --draft and vid strip draft: a quick look at the whole video before finishing. Only " +
                    "a full vid assemble cuts the clips, which vid strip out/clips/<name>.mp4 shows",
                )
                .bullet(
                  "ffs: ffmpeg-skill's tools for footage, covered by the footage-tools skill. Plain ffmpeg works too",
                );
            },
          );
        })
        .subsection("How To Work", (subsection) => {
          subsection.orderedList("Work in this order", (steps) => {
            steps
              .bullet(
                "Read the editing-workflow skill. Then read brief.json, run vid status and vid words, and look at the " +
                  "footage. On a blank canvas there is nothing to look at, so read what the requester sent instead",
              )
              .bullet(
                "Cut the footage if it has retakes or the requester asks for it shorter",
              )
              .bullet(
                "When the request recreates an interface or a component from code, read the recreating-ui skill " +
                  "before writing the storyboard",
              )
              .bullet(
                "Complete tokens.css, reading the brand-and-color skill: the theme's colours, two fonts from vid fonts",
              )
              .bullet(
                "Write storyboard.md: for each shot its id, span, layer, what it shows and how it moves, and the ids " +
                  "of the directions it meets. Check that every direction in the ledger is carried",
              )
              .bullet(
                "Make every shot with vid new, choosing a starter from the skills, in one bash call",
              )
              .bullet(
                "Call buildShots once with every shot. Write each brief for a designer who knows nothing else: the " +
                  "idea, the exact words on screen, where things sit relative to the speaker, what lands on which " +
                  "spoken word, and how the shot connects to its neighbours",
              )
              .bullet(
                "Look at what came back, and send back only the shots that miss, saying what to change",
              )
              .bullet(
                "Add what covers the whole video, such as captions or sound, then call finish",
              );
          });

          subsection.unorderedList("While you work", (habits) => {
            habits
              .bullet(
                "Your steps run one after another and the builders' run side by side, so give shots to builders " +
                  "rather than writing their pages yourself, and give them all at once",
              )
              .bullet("Chain commands in one bash call to save steps")
              .bullet(
                "Look before you judge: a frame sheet takes seconds, and a shot that passes its check can still look wrong",
              )
              .bullet(
                "Untouched footage stays as it is. Only spans with a shot are rendered again",
              )
              .bullet(
                "The project is delivered with the video, and a later request to change the edit starts from it. " +
                  "Keep storyboard.md and notes.md true to the edit as it ends up",
              );
          });
        });

      if (asks > 0) {
        taskSection.subsection("Asking The Requester", (subsection) => {
          subsection
            .text(
              "The requester asked to see the plan before it is carried out. Once storyboard.md is written, and " +
                "before any shot is built, call ask: say in a few sentences what the edit will do, and send " +
                "storyboard.md with the question. What they reply is read into the ledger, so read what the tool " +
                "returns, bring the storyboard in line with it, and then build.",
            )
            .text(
              asks === 1
                ? "You can ask once, so make it this question."
                : `You can ask ${asks} times. Before finishing, show them the video as well: run vid assemble ` +
                    "--draft and send out/draft.mp4 with a question that says what to look at. Keep any other " +
                    "question for a choice only they can make.",
            );
        });
      }

      taskSection
        .subsection("Time", (subsection) => {
          subsection.text(
            `Aim to finish within ${target} minutes, and the edit stops at ${ceiling}. The end of every tool result ` +
              "says how much is used. One wave of builders fits the target; a second wave for the shots that miss " +
              "fits the ceiling. Past the target, finish with what works rather than polishing, and at the ceiling " +
              "call finish at once, naming each direction the edit doesn't meet.",
          );
        })
        .subsection("Skills", (subsection) => {
          subsection.unorderedList(
            "Read these with readSkill before the work they cover",
            (list) => {
              skillLines(skills).forEach((line) => list.bullet(line));
            },
          );
        });
    });

    return renderer.render();
  }

  private prompt(
    { input, ledger, clock, documents, followUp, retired }: Session,
    { base, media, references, leftOut }: Opening,
  ) {
    const renderer = new MarkdownPromptRenderer();
    const rows = ledgerLines(ledger);
    const theme = themeLines(ledger.theme);

    renderer.section("edit", (editSection) => {
      editSection.subsection("Instructions", (subsection) => {
        subsection.text(input.instructions);

        if (input.maxDurationSeconds !== undefined) {
          subsection.text(
            `The edited video may run at most ${input.maxDurationSeconds} seconds, and so may each clip when it is delivered as clips.`,
          );
        }
      });

      if (followUp) {
        editSection.subsection("Earlier Edit", (subsection) => {
          subsection
            .text(
              "These instructions follow up on an edit of this footage that was already delivered. The project is " +
                "as that edit left it: its cut is applied, every shot's page and render are in place, tokens.css, " +
                "storyboard.md and notes.md are as they were, and out/final.mp4 is the video the requester has.",
            )
            .unorderedList(
              "So this is a change to that edit, not a new one",
              (rules) => {
                rules
                  .bullet(
                    "Look at out/final.mp4 with vid strip final, and read storyboard.md and notes.md, before deciding anything",
                  )
                  .bullet(
                    "When clips.json lists clips, the requester has those clips rather than out/final.mp4. Look at " +
                      "each with vid strip out/clips/<name>.mp4",
                  )
                  .bullet(
                    "Change what the instructions ask and leave the rest as it is. A shot nobody asked to change keeps its render",
                  )
                  .bullet(
                    "Send a shot that must change to buildShots with what to change, and make new shots with vid new. " +
                      "Bring storyboard.md in line with what you change",
                  )
                  .bullet(
                    "Directions the earlier edit met keep their verdict in the ledger until their shot changes. The " +
                      "new directions are open",
                  )
                  .bullet(
                    "If the cut must change, every shot then sits on other footage: after vid cut, move each onto " +
                      "its new span with vid new <id> --start S --end E --keep-page and render it again",
                  )
                  .bullet(
                    "When the look changes, bring tokens.css in line with brief.json's theme, which re-renders every shot that uses it",
                  );
              },
            );

          if (retired.length > 0) {
            subsection.unorderedList(
              "These earlier directions were withdrawn, so undo what met them",
              (list) => {
                retired.forEach(({ id, words }) =>
                  list.bullet(`${id} "${words}"`),
                );
              },
            );
          }
        });
      }

      editSection
        .subsection(base.canvas ? "Canvas" : "Footage", (subsection) => {
          if (base.canvas) {
            subsection
              .text(
                `There is no footage. The base is a blank, silent canvas of ${base.duration.toFixed(2)}s at ` +
                  `${base.width}x${base.height} and ${base.fps} frames a second, and every frame of the video is a ` +
                  "page a builder makes. Nothing is said in it, so directions are placed by time.",
              )
              .unorderedList("So", (rules) => {
                rules
                  .bullet(
                    "Cover the whole base with full shots, back to back, so no frame of the blank canvas shows",
                  )
                  .bullet(
                    "Skip vid cut, vid words, vid matte and vid plate, which work on footage. Time each shot by the storyboard",
                  )
                  .bullet(
                    "Narrate with speak only when the requester asks for narration, and place it in timeline.json",
                  );
              });
          } else {
            subsection.unorderedList(
              "The footage is ingested and is the base",
              (facts) => {
                facts
                  .bullet(
                    `It runs ${base.duration.toFixed(2)}s at ${base.width}x${base.height} and ${base.fps} frames a second`,
                  )
                  .bullet(
                    base.hasAudio
                      ? `${base.words.length} words were transcribed from it`
                      : "It has no sound",
                  );
              },
            );
          }

          subsection.unorderedList("The requester sent", (facts) => {
            facts
              .bullet(
                documents.length === 0
                  ? "No documents"
                  : `${documents.join(", ")}, already read into the ledger`,
              )
              .bullet(
                media.length === 0
                  ? "No images"
                  : `Images to use where the request calls for them, now at ${media.join(", ")}. Look at each with ` +
                      "view, and tell a shot's builder to copy the one it shows into the shot's directory",
              )
              .bullet(
                references.length === 0
                  ? "No files to build from"
                  : `Files to build from, as they sent them, now at ${references.join(", ")}. Read each before ` +
                      "writing the storyboard, and look at a video with vid strip. When a shot recreates what one " +
                      "shows, list its path in the shot's references, so its builder ports it faithfully, and add " +
                      "the exact colours it uses to tokens.css",
              );

            for (const { name, problem } of leftOut) {
              facts.bullet(`${name}, which wasn't copied in. ${problem}`);
            }
          });
        })
        .subsection("Theme", (subsection) => {
          if (theme.length === 0) {
            subsection.text(
              "The requester asked for no colours, fonts, pace or tone, so the look is yours to choose.",
            );

            return;
          }

          subsection.unorderedList("The requester asked for", (list) => {
            theme.forEach((line) => list.bullet(line));
          });
        })
        .subsection("Ledger", (subsection) => {
          if (rows.length === 0) {
            subsection.text(
              "The requester gave no directions beyond the instructions above.",
            );

            return;
          }

          subsection.unorderedList(
            "Every direction to meet, with where code placed it on the footage",
            (list) => {
              rows.forEach((line) => list.bullet(line));
            },
          );
        })
        .subsection("Clock", (subsection) => {
          subsection.text(
            `Reading the footage and the brief took ${Math.round(elapsedMs(clock) / 1000)} seconds of the edit's time.`,
          );
        });
    });

    return renderer.render();
  }
}

export const StudioServices = new Services();
