import type { BilledTask } from "@agentjam/lib-harness";
import { mapWithConcurrency } from "@agentjam/lib-utils";
import { artifact } from "@agentjam/sdk";
import {
  ANIMATION_CONCURRENCY,
  RENDERS_GROUP,
} from "../animation/constants.js";
import { AnimationServices } from "../animation/services.js";
import type { AnimationContext } from "../animation/types.js";
import { beatOrderProblem, contactFrames } from "../animation/utils.js";
import { CheckpointServices } from "../checkpoint/services.js";
import type { ChangeDecision, CheckpointContext } from "../checkpoint/types.js";
import { asksAt, scriptTable } from "../checkpoint/utils.js";
import { NarrationServices } from "../narration/services.js";
import { ProductionServices } from "../production/services.js";
import type {
  Production,
  ProductionChanges,
  ProductionScene,
  StyledProduction,
} from "../production/types.js";
import {
  scriptClips,
  toProject,
  unnarratedBeats,
} from "../production/utils.js";
import { MAX_REVIEW_ROUNDS } from "../quality/constants.js";
import { QualityServices } from "../quality/services.js";
import type { SceneFinding } from "../quality/types.js";
import { FINAL_RENDER } from "../sandbox/constants.js";
import { SandboxServices } from "../sandbox/services.js";
import type { RenderedScene, Workspace } from "../sandbox/types.js";
import { ScriptServices } from "../script/services.js";
import type { ExplainerBrief, Scene, Script } from "../script/types.js";
import { STYLE_IDS, STYLE_PACKS } from "../style/constants.js";
import { StyleServices } from "../style/services.js";
import type {
  StyleContext,
  StylePack,
  StyleSelection,
} from "../style/types.js";
import {
  chooseStyle,
  isStyleId,
  requestedStyle,
  sandboxStyle,
} from "../style/utils.js";
import type {
  Cut,
  Explainer,
  ProductionContext,
  VideoModels,
} from "./types.js";
import { blockingScenes, toTimedScript } from "./utils.js";

class Services {
  public isConfigured() {
    return SandboxServices.isConfigured() && NarrationServices.isConfigured();
  }

  public async produce(
    brief: ExplainerBrief,
    context: ProductionContext,
  ): Promise<Explainer> {
    const drafted = await this.writeScript(brief, context);
    const narrated = await this.narrate(drafted, context);

    return this.inSandbox(narrated, context, (checked, workspace) =>
      this.chooseStyle(checked, workspace, context),
    );
  }

  public async remake(
    production: StyledProduction,
    changes: ProductionChanges,
    context: ProductionContext,
  ): Promise<Explainer> {
    const scripted = changes.scriptNotes
      ? await this.reviseScript(production, changes.scriptNotes, context)
      : production;

    const narrated = await this.narrate(scripted, context);

    return this.inSandbox(narrated, context, (checked, workspace) =>
      this.applyChanges(checked, changes, workspace, context),
    );
  }

  private async inSandbox<P extends Production>(
    production: P,
    context: ProductionContext,
    applyStyle: (checked: P, workspace: Workspace) => Promise<StyledProduction>,
  ) {
    const { task } = context;

    const workspace = await task.step(
      "Starting the animation sandbox",
      () => SandboxServices.open(task.id),
      { done: "Started the animation sandbox" },
    );

    try {
      const checked = await this.checkNarration(production, workspace, context);
      const styled = await applyStyle(checked, workspace);
      const animated = await this.animate(styled, workspace, context);

      const storyboarded = await this.approveStoryboard(
        animated,
        workspace,
        context,
      );

      const rendered = await this.renderScenes(
        storyboarded,
        workspace,
        context,
      );

      return await this.finish(rendered, workspace, context);
    } finally {
      await SandboxServices.close(workspace, task);
    }
  }

  private async reviseScript(
    production: StyledProduction,
    notes: string,
    context: ProductionContext,
  ) {
    const { production: revised } = ProductionServices.revise(
      production,
      await this.redraft(production, notes, context),
    );

    return revised;
  }

  private redraft(
    production: Production,
    notes: string,
    { models, task }: ProductionContext,
  ) {
    return ScriptServices.draftScript(
      production.brief,
      models.script,
      task,
      task.signal,
      {
        script: production.drafted.script,
        notes,
      },
    );
  }

  private applyChanges(
    production: StyledProduction,
    changes: ProductionChanges,
    workspace: Workspace,
    context: ProductionContext,
  ) {
    const newStyle =
      changes.styleId !== null && changes.styleId !== production.style.pack.id
        ? requestedStyle(changes.styleId)
        : undefined;

    const restyleNotes = newStyle
      ? [
          `Restyle the scene in the ${newStyle.pack.name} art style: keep its layout, motion and ` +
            "timing, but take every color from self.palette and follow the style's traits",
        ]
      : [];

    const notes = new Map(
      production.drafted.script.scenes.flatMap(({ number }) => {
        const sceneNotes = [
          ...restyleNotes,
          ...(changes.sceneNotes.get(number) ?? []),
        ];

        return sceneNotes.length ? [[number, sceneNotes] as const] : [];
      }),
    );

    return this.reanimate(
      { ...production, style: newStyle ?? production.style },
      notes,
      workspace,
      context,
    );
  }

  private async reanimate(
    production: StyledProduction,
    notes: Map<number, string[]>,
    workspace: Workspace,
    context: ProductionContext,
  ): Promise<StyledProduction> {
    const targets = [...production.scenes.values()].filter(({ scene }) =>
      notes.has(scene.number),
    );

    if (targets.length === 0) return production;

    const animationContext = this.animationContext(
      production,
      workspace,
      context,
    );

    const revisions = await mapWithConcurrency(
      targets,
      ANIMATION_CONCURRENCY,
      ({ scene, code }) =>
        AnimationServices.animateScene(scene, animationContext, {
          revision: { code, notes: notes.get(scene.number) ?? [] },
        }),
    );

    return ProductionServices.withScenes(production, revisions);
  }

  private async writeScript(brief: ExplainerBrief, context: ProductionContext) {
    const { models, task } = context;

    const drafted = await task.step(
      "Drafting the script",
      () => ScriptServices.draftScript(brief, models.script, task, task.signal),
      { done: "Drafted the script" },
    );

    const production = ProductionServices.start(brief, drafted);

    if (!asksAt(context.checkpoints, "script")) return production;

    const { state, records } = await CheckpointServices.run(
      {
        key: "script",
        state: drafted,
        present: ({ script }) => ({
          artifacts: [
            artifact(scriptTable(script), {
              name: "script-draft.md",
              mimeType: "text/markdown",
              key: "checkpoint-script",
            }),
          ],
          question:
            "Here's the draft script, scene by scene and beat by beat, in script-draft.md. Is it " +
            "right, or what should change?",
          options: [],
        }),
        apply: async (current, decision) =>
          decision.action === "revise"
            ? ScriptServices.draftScript(
                brief,
                models.script,
                task,
                task.signal,
                {
                  script: current.script,
                  notes: decision.notes,
                },
              )
            : current,
      },
      this.checkpointContext(context),
    );

    return { ...production, drafted: state, checkpoints: records };
  }

  private async narrate<P extends Production>(
    production: P,
    { task }: ProductionContext,
  ) {
    const pending = unnarratedBeats(production);

    if (pending.size === 0) return production;

    const clips = await task.step(
      `Recording narration for ${pending.size} beats`,
      () =>
        NarrationServices.narrate(
          production.drafted.script,
          task,
          task.signal,
          pending,
        ),
      { done: `Recorded narration for ${pending.size} beats` },
    );

    return ProductionServices.withClips(production, clips);
  }

  private async checkNarration<P extends Production>(
    production: P,
    workspace: Workspace,
    { task }: ProductionContext,
  ) {
    const clips = scriptClips(production);

    await SandboxServices.uploadNarration(workspace, clips);

    const check = await task.step(
      "Checking the narration",
      () =>
        QualityServices.checkNarration(
          production.drafted.script,
          clips,
          workspace,
          task,
          task.signal,
        ),
      { done: "Checked the narration" },
    );

    return {
      ...ProductionServices.withClips(production, check.clips),
      narration: check.report,
    };
  }

  private async chooseStyle(
    production: Production,
    workspace: Workspace,
    context: ProductionContext,
  ): Promise<StyledProduction> {
    const { task, models } = context;

    const styleContext: StyleContext = {
      animation: this.unstyledContext(production, workspace, context),
      chooser: models.script,
      reviewer: models.review,
    };

    const style = await task.step(
      "Choosing the art style",
      () => StyleServices.select(production.brief, styleContext),
      { done: "Chose the art style" },
    );

    if (style.source !== "bake-off" || !asksAt(context.checkpoints, "style")) {
      return ProductionServices.restyle(production, style);
    }

    const { state, records } = await CheckpointServices.run<StyleSelection>(
      {
        key: "style",
        state: style,
        present: (selection) => ({
          artifacts: selection.stills.map(({ styleId, still }) =>
            artifact(
              new File([Buffer.from(still)], `style-${styleId}.jpg`, {
                type: "image/jpeg",
              }),
              {
                key: `checkpoint-style-${styleId}`,
              },
            ),
          ),
          question:
            `I tried ${selection.stills.map(({ styleId }) => STYLE_PACKS[styleId].name).join(", ")} ` +
            `on the opening, shown in the style-*.jpg stills. ${selection.pack.name} looked best, so ` +
            "I'll use it. Shall I, or would you like another style or a different look?",
          options: STYLE_IDS.map((styleId) => ({
            id: styleId,
            description: STYLE_PACKS[styleId].summary,
          })),
        }),
        apply: (selection, decision) =>
          this.reviseStyle(selection, decision, production.brief, styleContext),
      },
      this.checkpointContext(context, workspace),
    );

    return {
      ...ProductionServices.restyle(production, state),
      checkpoints: [...production.checkpoints, ...records],
    };
  }

  private async reviseStyle(
    selection: StyleSelection,
    decision: ChangeDecision,
    brief: ExplainerBrief,
    styleContext: StyleContext,
  ) {
    switch (decision.action) {
      case "choose":
        return isStyleId(decision.optionId)
          ? chooseStyle(selection, decision.optionId)
          : selection;

      case "revise":
        return StyleServices.select(
          { ...brief, style: "auto", styleNotes: decision.notes },
          styleContext,
        );

      default: {
        const unhandled: never = decision;

        throw new Error(
          `Unhandled style decision: ${JSON.stringify(unhandled)}`,
        );
      }
    }
  }

  private async animate(
    production: StyledProduction,
    workspace: Workspace,
    context: ProductionContext,
  ): Promise<StyledProduction> {
    const { scenes, style } = production;

    const pending = production.drafted.script.scenes.filter(
      ({ number }) => !scenes.has(number),
    );

    if (pending.length === 0) return production;

    const starters = new Map(
      scenes.size === 0 && style.starterCode !== undefined
        ? [[1, style.starterCode]]
        : [],
    );

    const animated = await AnimationServices.animateScenes(
      pending,
      this.animationContext(production, workspace, context),
      starters,
    );

    return ProductionServices.withScenes(production, animated);
  }

  private async approveStoryboard(
    production: StyledProduction,
    workspace: Workspace,
    context: ProductionContext,
  ): Promise<StyledProduction> {
    if (!asksAt(context.checkpoints, "storyboard")) return production;

    const { state, records } = await CheckpointServices.run(
      {
        key: "storyboard",
        state: production,
        present: ({ drafted, scenes }) => ({
          artifacts: drafted.script.scenes.flatMap(({ number }) => {
            const sheet = scenes.get(number)?.sheet;

            return sheet
              ? [
                  artifact(
                    new File(
                      [Buffer.from(sheet)],
                      `storyboard-scene-${number}.jpg`,
                      {
                        type: "image/jpeg",
                      },
                    ),
                    { key: `checkpoint-storyboard-${number}` },
                  ),
                ]
              : [];
          }),
          question:
            "Here's the storyboard: contact sheets of the scenes' previews, in the " +
            "storyboard-scene-*.jpg files, labeled by beat. Shall I render it in full, or what " +
            "should change? Name the scenes, and say if the narration should change too.",
          options: [],
        }),
        apply: (current, decision) =>
          decision.action === "revise"
            ? this.reviseStoryboard(current, decision, workspace, context)
            : Promise.resolve(current),
      },
      this.checkpointContext(context, workspace),
    );

    return { ...state, checkpoints: [...state.checkpoints, ...records] };
  }

  private async reviseStoryboard(
    production: StyledProduction,
    {
      notes,
      sceneNumbers,
      changesNarration,
    }: Extract<ChangeDecision, { action: "revise" }>,
    workspace: Workspace,
    context: ProductionContext,
  ): Promise<StyledProduction> {
    if (changesNarration) {
      const drafted = await context.task.step(
        "Revising the script",
        () => this.redraft(production, notes, context),
        { done: "Revised the script" },
      );

      const { production: revised } = ProductionServices.revise(
        production,
        drafted,
      );

      const narrated = await this.narrate(revised, context);
      const checked = await this.checkNarration(narrated, workspace, context);

      return this.animate(checked, workspace, context);
    }

    const targets = production.drafted.script.scenes.filter(
      ({ number }) =>
        sceneNumbers.length === 0 || sceneNumbers.includes(number),
    );

    return this.reanimate(
      production,
      new Map(targets.map(({ number }) => [number, [notes]])),
      workspace,
      context,
    );
  }

  private async renderScenes(
    production: StyledProduction,
    workspace: Workspace,
    { task }: ProductionContext,
  ): Promise<StyledProduction> {
    const pending = [...production.scenes.values()].filter(
      ({ scene }) => !production.renders.has(scene.number),
    );

    const total = production.drafted.script.scenes.length;

    const renders = await mapWithConcurrency(
      pending,
      ANIMATION_CONCURRENCY,
      async ({ scene, code }) => {
        const render = await task.step(
          `Rendering scene ${scene.number} of ${total} in full resolution`,
          () =>
            this.renderFinal(
              workspace,
              scene,
              code,
              production.style.pack,
              task.signal,
            ),
          {
            group: RENDERS_GROUP,
            done: `Rendered scene ${scene.number} of ${total} in full resolution`,
          },
        );

        return [scene.number, render] as const;
      },
    );

    return ProductionServices.withRenders(production, new Map(renders));
  }

  private async finish(
    production: StyledProduction,
    workspace: Workspace,
    context: ProductionContext,
  ): Promise<Explainer> {
    const { models, task } = context;
    const { script } = production.drafted;
    const pack = production.style.pack;

    const animationContext = this.animationContext(
      production,
      workspace,
      context,
    );

    // INVARIANT: every scene of the script has been animated and rendered by now.
    let scenes = script.scenes.map(({ number }) =>
      production.scenes.get(number)!,
    );

    let renders = script.scenes.map(({ number }) =>
      production.renders.get(number)!,
    );

    let cut: Cut;
    let findings: SceneFinding[];
    const revisedScenes: number[] = [];

    for (let round = 0; ; round++) {
      ({ cut, findings } = await task.step(
        "Stitching the scenes together and reviewing the video",
        async () => {
          const assembled = await this.assemble(
            workspace,
            script,
            renders,
            pack,
            task.signal,
          );

          const reviewed = await this.review(
            models.review,
            workspace,
            script,
            pack,
            renders,
            assembled,
            task,
            task.signal,
          );

          return {
            cut: assembled,
            findings: [...assembled.findings, ...reviewed],
          };
        },
        { done: "Stitched the scenes together and reviewed the video" },
      ));

      const blocking = blockingScenes(findings);

      if (blocking.length === 0 || round === MAX_REVIEW_ROUNDS) break;

      const revised = `scene${blocking.length > 1 ? "s" : ""} ${blocking.join(", ")}`;

      const revisions = await task.step(
        `Revising ${revised} after review`,
        () =>
          mapWithConcurrency(blocking, ANIMATION_CONCURRENCY, (sceneNumber) =>
            this.revise(scenes[sceneNumber - 1]!, findings, animationContext),
          ),
        { done: `Revised ${revised} after review` },
      );

      for (const revision of revisions) {
        if (!revision) continue;

        const index = revision.scene.scene.number - 1;

        scenes = scenes.with(index, revision.scene);
        renders = renders.with(index, revision.render);
        revisedScenes.push(revision.scene.scene.number);
      }
    }

    const finished = {
      ...production,
      scenes: new Map(
        scenes.map((scene) => [scene.scene.number, scene] as const),
      ),
    };

    // WARNING: the video goes out before the project the task returns, since a recap lists the newest
    // artifacts first and a follow-up's recap leaves out those past the platform's limit on files.
    await SandboxServices.deliverVideo(
      workspace,
      cut.videoPath,
      "explainer.mp4",
      task,
    );

    return {
      script: cut.timedScript,
      project: toProject(finished, NarrationServices.voice()),
      quality: {
        style: {
          styleId: pack.id,
          source: production.style.source,
          candidates: production.style.candidates,
        },
        checkpoints: production.checkpoints,
        scriptIssues: production.drafted.issues,
        narration: production.narration,
        scenes: scenes.map(({ scene, notes }) => ({
          sceneNumber: scene.number,
          previewNotes: notes,
        })),
        film: cut.film,
        findings,
        revisedScenes,
      },
    };
  }

  private checkpointContext(
    { models, task }: ProductionContext,
    workspace?: Workspace,
  ): CheckpointContext {
    return {
      task,
      model: models.review,
      pause:
        workspace &&
        ((wait) => SandboxServices.whilePaused(workspace, task.signal, wait)),
    };
  }

  private unstyledContext(
    production: Production,
    workspace: Workspace,
    { models, task }: ProductionContext,
  ): Omit<AnimationContext, "style"> {
    return {
      model: models.animation,
      task,
      workspace,
      script: production.drafted.script,
      clipDurations: new Map(
        scriptClips(production).map(({ beatId, durationSeconds }) => [
          beatId,
          durationSeconds,
        ]),
      ),
    };
  }

  private animationContext(
    production: StyledProduction,
    workspace: Workspace,
    context: ProductionContext,
  ): AnimationContext {
    return {
      ...this.unstyledContext(production, workspace, context),
      style: production.style.pack,
    };
  }

  private async assemble(
    workspace: Workspace,
    script: Script,
    renders: RenderedScene[],
    style: StylePack,
    signal: AbortSignal,
  ): Promise<Cut> {
    const videoPath = await SandboxServices.stitch(
      workspace,
      renders.map((render) => render.videoPath),
      style.grain,
      signal,
    );

    const timedScript = toTimedScript(
      script,
      renders.map(({ timeline }) => timeline),
    );

    const inspection = await QualityServices.inspectFilm(
      workspace,
      videoPath,
      timedScript,
      style,
      signal,
    );

    return { videoPath, timedScript, ...inspection };
  }

  private async review(
    model: VideoModels["review"],
    workspace: Workspace,
    script: Script,
    style: StylePack,
    renders: RenderedScene[],
    cut: Cut,
    task: BilledTask,
    signal: AbortSignal,
  ) {
    const sheets = await mapWithConcurrency(
      script.scenes,
      ANIMATION_CONCURRENCY,
      async (scene) => ({
        sceneNumber: scene.number,
        sheet: await SandboxServices.contactSheet(
          workspace,
          `${scene.className}_final`,
          renders[scene.number - 1]!.videoPath,
          contactFrames(renders[scene.number - 1]!.timeline),
          signal,
        ),
      }),
    );

    const strip = await SandboxServices.contactSheet(
      workspace,
      "film_strip",
      cut.videoPath,
      cut.timedScript.scenes.map(({ startSeconds, endSeconds }, index) => ({
        seconds: (startSeconds + endSeconds) / 2,
        label: `Scene ${index + 1}`,
      })),
      signal,
    );

    return QualityServices.review(
      model,
      script,
      style,
      sheets,
      strip,
      task,
      signal,
    );
  }

  private async revise(
    animated: ProductionScene,
    findings: SceneFinding[],
    context: AnimationContext,
  ) {
    const notes = findings
      .filter(({ sceneNumber }) => sceneNumber === animated.scene.number)
      .map(({ issue }) => issue);

    try {
      const scene = await AnimationServices.animateScene(
        animated.scene,
        context,
        {
          revision: { code: animated.code, notes },
        },
      );

      const render = await this.renderFinal(
        context.workspace,
        scene.scene,
        scene.code,
        context.style,
        context.task.signal,
      );

      return { scene, render };
    } catch (error) {
      context.task.signal.throwIfAborted();

      console.error(
        `Revising scene ${animated.scene.number} failed, keeping its first cut`,
        error,
      );

      return undefined;
    }
  }

  private async renderFinal(
    workspace: Workspace,
    scene: Scene,
    code: string,
    style: StylePack,
    signal: AbortSignal,
  ) {
    const render = await SandboxServices.renderScene(
      workspace,
      scene,
      code,
      FINAL_RENDER,
      sandboxStyle(style),
      signal,
    );

    if (!render.ok) {
      throw new Error(
        `Scene ${scene.number} rendered as a preview but failed in full resolution: ${render.error}`,
      );
    }

    const orderProblem = beatOrderProblem(scene, render.timeline);

    if (orderProblem) {
      throw new Error(
        `Scene ${scene.number} failed in full resolution: ${orderProblem}`,
      );
    }

    return render;
  }
}

export const ExplainerServices = new Services();
