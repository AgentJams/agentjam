import type { SceneFinding } from "../quality/types.js";
import type { BeatTiming } from "../sandbox/types.js";
import type { Script } from "../script/types.js";
import type { TimedScene, TimedScript } from "./types.js";

const roundSeconds = (seconds: number) => Math.round(seconds * 100) / 100;

/**
 * Places every beat of a script on the final video's timeline, using the timing each scene's
 * render recorded.
 *
 * Precondition: `timelines[i]` is the timeline of `script.scenes[i]`, which played each of its
 * beats once, in order, and nothing after its last beat.
 *
 * @param script The script the video was made from.
 * @param timelines The timeline of each scene's final render, in script order.
 * @return The script with the start and end of every scene and beat in the final video, in seconds.
 */
export const toTimedScript = (
  script: Script,
  timelines: BeatTiming[][],
): TimedScript => {
  let sceneStart = 0;

  const scenes = script.scenes.map((scene, sceneIndex): TimedScene => {
    const timeline = timelines[sceneIndex] ?? [];
    const sceneLength = timeline.at(-1)?.endSeconds ?? 0;

    const beats = scene.beats.map(({ narration, visuals }, beatIndex) => ({
      startSeconds: roundSeconds(
        sceneStart + (timeline[beatIndex]?.startSeconds ?? 0),
      ),
      endSeconds: roundSeconds(
        sceneStart + (timeline[beatIndex]?.endSeconds ?? 0),
      ),
      narration,
      visuals,
    }));

    const timedScene = {
      title: scene.title,
      startSeconds: roundSeconds(sceneStart),
      endSeconds: roundSeconds(sceneStart + sceneLength),
      beats,
    };

    sceneStart += sceneLength;

    return timedScene;
  });

  return {
    title: script.title,
    durationSeconds: roundSeconds(sceneStart),
    scenes,
  };
};

export const blockingScenes = (findings: SceneFinding[]) =>
  [
    ...new Set(
      findings
        .filter(({ severity }) => severity === "blocking")
        .map(({ sceneNumber }) => sceneNumber),
    ),
  ].toSorted((first, second) => first - second);
