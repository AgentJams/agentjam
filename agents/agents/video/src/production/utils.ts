import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { NarrationClip, Voice } from "../narration/types.js";
import { pcmDurationSeconds, wavPcm } from "../narration/utils.js";
import { scriptIssues } from "../quality/utils.js";
import type { Script } from "../script/types.js";
import { scriptBeats, toDraft, toScript } from "../script/utils.js";
import { requestedStyle } from "../style/utils.js";
import { PROJECT_VERSION } from "./constants.js";
import type {
  Production,
  Project,
  ScriptDiff,
  StyledProduction,
} from "./types.js";

export const clipKey = (narration: string) =>
  createHash("sha256").update(narration).digest("hex");

export const diffScripts = (previous: Script, next: Script): ScriptDiff => {
  const previousNarration = new Map(
    scriptBeats(previous).map(({ id, narration }) => [id, narration]),
  );

  return {
    changedBeats: scriptBeats(next)
      .filter(({ id, narration }) => previousNarration.get(id) !== narration)
      .map(({ id }) => id),
    affectedScenes: next.scenes
      .filter(
        (scene) => !isDeepStrictEqual(scene, previous.scenes[scene.number - 1]),
      )
      .map(({ number }) => number),
  };
};

export const scriptClips = ({ drafted, clips }: Production): NarrationClip[] =>
  scriptBeats(drafted.script).flatMap(({ id, narration }) => {
    const clip = clips.get(clipKey(narration));

    return clip ? [{ ...clip, beatId: id, file: `${id}.wav` }] : [];
  });

export const unnarratedBeats = ({ drafted, clips }: Production) =>
  new Set(
    scriptBeats(drafted.script)
      .filter(({ narration }) => !clips.has(clipKey(narration)))
      .map(({ id }) => id),
  );

export const keepScenes = <T>(
  items: Map<number, T>,
  keep: (sceneNumber: number) => boolean,
) => new Map([...items].filter(([sceneNumber]) => keep(sceneNumber)));

export const toProject = (
  production: StyledProduction,
  voice: Voice,
): Project => ({
  version: PROJECT_VERSION,
  brief: production.brief,
  script: toDraft(production.drafted.script),
  styleId: production.style.pack.id,
  scenes: [...production.scenes.values()].map(({ scene, code, notes }) => ({
    sceneNumber: scene.number,
    code,
    notes,
  })),
  voice,
  clips: scriptBeats(production.drafted.script).flatMap(({ narration }) => {
    const clip = production.clips.get(clipKey(narration));

    return clip
      ? [{ narration, wav: Buffer.from(clip.wav).toString("base64") }]
      : [];
  }),
});

/**
 * Restores a production from a project file. The script is renumbered, so its beat ids and class
 * names are the agent's own rather than the file's, and each clip's duration is measured from its
 * audio. Clips recorded in another voice, or that aren't narration WAVs, are dropped to be recorded again.
 *
 * Postcondition: the production has no previews or renders, so every scene is rendered again.
 *
 * @param project The project file, parsed.
 * @param voice The voice the agent records with now.
 * @return The production, styled as the project was.
 */
export const fromProject = (
  project: Project,
  voice: Voice,
): StyledProduction => {
  const script = toScript(project.script);

  const recorded = new Map(
    isDeepStrictEqual(project.voice, voice)
      ? project.clips.map(
          ({ narration, wav }) =>
            [narration, Buffer.from(wav, "base64")] as const,
        )
      : [],
  );

  const clips = scriptBeats(script).flatMap(({ id, narration }) => {
    const wav = recorded.get(narration);
    const pcm = wav && wavPcm(wav);

    if (!pcm) return [];

    const clip = {
      beatId: id,
      file: `${id}.wav`,
      durationSeconds: pcmDurationSeconds(pcm),
      wav,
    };

    return [[clipKey(narration), clip] as const];
  });

  const scenes = project.scenes.flatMap(({ sceneNumber, code, notes }) => {
    const scene = script.scenes[sceneNumber - 1];

    return scene
      ? [[sceneNumber, { scene, code, notes, sheet: undefined }] as const]
      : [];
  });

  return {
    brief: project.brief,
    drafted: { script, issues: scriptIssues(script) },
    clips: new Map(clips),
    narration: [],
    style: requestedStyle(project.styleId),
    scenes: new Map(scenes),
    renders: new Map(),
    checkpoints: [],
  };
};
