import { MarkdownPromptRenderer } from "@4arch/strompt";
import { computeUsageCostCents } from "@agentjam/lib-costs";
import type { BilledTask } from "@agentjam/lib-harness";
import { generateText, Output, type LanguageModel, type UserContent } from "ai";
import type { TimedScript } from "../explainer/types.js";
import { NarrationServices } from "../narration/services.js";
import type { NarrationClip } from "../narration/types.js";
import { TARGET_LOUDNESS_LUFS } from "../sandbox/constants.js";
import { SandboxServices } from "../sandbox/services.js";
import type {
  FilmMetrics,
  HeardNarration,
  Workspace,
} from "../sandbox/types.js";
import type { Script } from "../script/types.js";
import { scriptBeats } from "../script/utils.js";
import type { StylePack } from "../style/types.js";
import { styleBlock } from "../style/utils.js";
import { MAX_NARRATION_WER, MIN_BLANK_RUN_SECONDS } from "./constants.js";
import {
  reviewSchema,
  type FilmInspection,
  type NarrationCheck,
  type ReviewSheet,
  type SceneFinding,
} from "./types.js";
import { filmIssues, wordErrorRate } from "./utils.js";

const heardText = (heard: HeardNarration, beatId: string) =>
  (heard[beatId] ?? []).map(({ word }) => word).join(" ");

class Services {
  /**
   * Transcribes every narration clip and records again, once, any clip the recognizer heard too
   * differently from the script, since a voice that garbles a line can't be fixed by the animation.
   *
   * Precondition: the clips have been uploaded to the workspace.
   *
   * Postcondition: the workspace holds the final clips and the words heard in each, and any retakes
   * have been billed to `task`.
   *
   * @param script The script the clips narrate.
   * @param clips The clips, one per beat.
   * @param workspace The task's workspace.
   * @param task The task retakes are billed to.
   * @param signal Aborts the work when the task is canceled.
   * @return The final clips, the words heard in each, and each beat's word error rate.
   * @throws {Error} If transcription or a retake fails.
   */
  public async checkNarration(
    script: Script,
    clips: NarrationClip[],
    workspace: Workspace,
    task: BilledTask,
    signal: AbortSignal,
  ): Promise<NarrationCheck> {
    const beats = scriptBeats(script);

    const firstHearing = await SandboxServices.transcribe(
      workspace,
      [],
      signal,
    );

    const misheard = beats.filter(
      ({ id, narration }) =>
        wordErrorRate(narration, heardText(firstHearing, id)) >
        MAX_NARRATION_WER,
    );

    if (misheard.length === 0) {
      return {
        clips,
        heard: firstHearing,
        report: beats.map(({ id, narration }) => ({
          beatId: id,
          wordErrorRate: wordErrorRate(narration, heardText(firstHearing, id)),
          resynthesized: false,
        })),
      };
    }

    const retakeIds = new Set(misheard.map(({ id }) => id));

    const retakes = await NarrationServices.narrate(
      script,
      task,
      signal,
      retakeIds,
    );

    const finalClips = clips.map(
      (clip) => retakes.find(({ beatId }) => beatId === clip.beatId) ?? clip,
    );

    await SandboxServices.uploadNarration(workspace, finalClips);

    const heard = await SandboxServices.transcribe(
      workspace,
      [...retakeIds],
      signal,
    );

    return {
      clips: finalClips,
      heard,
      report: beats.map(({ id, narration }) => ({
        beatId: id,
        wordErrorRate: wordErrorRate(narration, heardText(heard, id)),
        resynthesized: retakeIds.has(id),
      })),
    };
  }

  /**
   * Measures the finished video, turning blank stretches into blocking findings for the scenes
   * they're in, and every other off-target measurement into a reported issue.
   *
   * @param workspace The task's workspace.
   * @param videoPath The finished video, relative to the workspace.
   * @param timedScript When each scene plays in the video.
   * @param style The video's art style.
   * @param signal Aborts the measurement when the task is canceled.
   * @return The measurements and issues, and the blank-stretch findings.
   */
  public async inspectFilm(
    workspace: Workspace,
    videoPath: string,
    timedScript: TimedScript,
    style: StylePack,
    signal: AbortSignal,
  ): Promise<FilmInspection> {
    let metrics: FilmMetrics;

    try {
      metrics = await SandboxServices.inspectFilm(
        workspace,
        videoPath,
        timedScript.scenes.slice(1).map(({ startSeconds }) => startSeconds),
        signal,
      );
    } catch (error) {
      signal.throwIfAborted();

      return {
        film: {
          metrics: null,
          issues: [`The video couldn't be measured: ${String(error)}`],
        },
        findings: [],
      };
    }

    const findings = metrics.blankRuns
      .filter(([start, end]) => end - start >= MIN_BLANK_RUN_SECONDS)
      .flatMap(([start, end]): SceneFinding[] => {
        const sceneIndex = timedScript.scenes.findIndex(
          ({ startSeconds, endSeconds }) =>
            start >= startSeconds && start < endSeconds,
        );

        const scene = timedScript.scenes[sceneIndex];

        if (!scene) return [];

        return [
          {
            sceneNumber: sceneIndex + 1,
            severity: "blocking",
            source: "film",
            issue:
              `The screen is blank from ${(start - scene.startSeconds).toFixed(1)}s to ` +
              `${(end - scene.startSeconds).toFixed(1)}s into the scene while the narration plays. ` +
              "Keep something on screen until the scene's last moment",
          },
        ];
      });

    return {
      film: {
        metrics,
        issues: filmIssues(
          metrics,
          TARGET_LOUDNESS_LUFS,
          style.allowBluePurple,
        ),
      },
      findings,
    };
  }

  public async review(
    model: LanguageModel,
    script: Script,
    style: StylePack,
    sheets: ReviewSheet[],
    strip: Uint8Array,
    task: BilledTask,
    signal: AbortSignal,
  ): Promise<SceneFinding[]> {
    const content: UserContent = [
      { type: "text", text: this.reviewPrompt(script) },
      ...sheets.flatMap(({ sceneNumber, sheet }) => [
        { type: "text" as const, text: `Scene ${sceneNumber}:` },
        { type: "file" as const, data: sheet, mediaType: "image/jpeg" },
      ]),
      {
        type: "text",
        text: "One frame from the middle of each scene, in order:",
      },
      { type: "file", data: strip, mediaType: "image/jpeg" },
    ];

    const result = await generateText({
      model,
      instructions: this.reviewInstructions(style),
      messages: [{ role: "user", content }],
      output: Output.object({ schema: reviewSchema }),
      abortSignal: signal,
    });

    task.incrementCost(computeUsageCostCents(model, result.usage));

    const sceneNumbers = new Set(script.scenes.map(({ number }) => number));

    return result.output.findings
      .filter(({ sceneNumber }) => sceneNumbers.has(sceneNumber))
      .map((finding) => ({ ...finding, source: "review" }));
  }

  private reviewInstructions(style: StylePack) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("task", (taskSection) => {
      taskSection
        .subsection("Introduction", (subsection) => {
          subsection.text(
            "You review explainer videos before they're delivered, as a demanding viewer would. " +
              "You see each scene as a contact sheet of labeled frames from the middle and end of " +
              "every beat, alongside the narration and what the script planned to show. You never " +
              "see the code, so judge only what's on screen.",
          );
        })
        .subsection("What To Look For", (subsection) => {
          subsection.unorderedList("Report a scene's issues when", (issues) => {
            issues
              .bullet(
                "Text or objects overlap, are cut off by the frame's edge, or are too small to read",
              )
              .bullet("Text has too little contrast with what's behind it")
              .bullet(
                "What's on screen doesn't match the narration, or contradicts it",
              )
              .bullet(
                "The frame is empty, cluttered, or lopsided for a long stretch",
              )
              .bullet(
                "A scene breaks the art style's signature traits or shows one of its known failures",
              );
          });
        })
        .subsection("Consistency", (subsection) => {
          subsection.text(
            "The last image is a strip of one frame from the middle of each scene. Mark a scene " +
              "blocking if, next to the others, it looks like it belongs to another video: a " +
              "different background, palette, lettering or drawing style.",
          );
        })
        .subsection("Severity", (subsection) => {
          subsection.text(
            "Mark an issue blocking only when a viewer would clearly notice it and be confused or " +
              "put off, since blocking issues send the scene back to be animated again. Mark " +
              "everything else minor. Return no findings for scenes that look right.",
          );
        });

      styleBlock(taskSection, style);
    });

    return renderer.render();
  }

  private reviewPrompt(script: Script) {
    const renderer = new MarkdownPromptRenderer();

    renderer.section("video", (videoSection) => {
      videoSection.subsection("Title", (subsection) => {
        subsection.text(script.title);
      });

      script.scenes.forEach((scene) =>
        videoSection.subsection(
          `Scene ${scene.number}: ${scene.title}`,
          (subsection) => {
            subsection.unorderedList(
              "Its beats, labeled by id on the contact sheet:",
              (beats) => {
                scene.beats.forEach(({ id, narration, visuals }) =>
                  beats.bullet(
                    `${id}. Narration: "${narration}" Planned visuals: ${visuals}`,
                  ),
                );
              },
            );
          },
        ),
      );
    });

    return renderer.render();
  }
}

export const QualityServices = new Services();
