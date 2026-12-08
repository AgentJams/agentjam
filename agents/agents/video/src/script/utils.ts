import { MAX_BEATS_PER_SCENE, MAX_SCENES } from "./constants.js";
import type { DraftScript, Script } from "./types.js";

export const toScript = (draft: DraftScript): Script => {
  const scenes = draft.scenes
    .map((scene) => ({
      ...scene,
      beats: scene.beats
        .filter(({ narration }) => narration.trim())
        .slice(0, MAX_BEATS_PER_SCENE),
    }))
    .filter(({ beats }) => beats.length > 0)
    .slice(0, MAX_SCENES)
    .map(({ beats, ...scene }, sceneIndex) => ({
      ...scene,
      number: sceneIndex + 1,
      className: `Scene${sceneIndex + 1}`,
      beats: beats.map((beat, beatIndex) => ({
        ...beat,
        id: `s${sceneIndex + 1}b${beatIndex + 1}`,
      })),
    }));

  if (scenes.length === 0) {
    throw new Error("The drafted script has no narration");
  }

  return { title: draft.title, scenes };
};

export const scriptBeats = (script: Script) =>
  script.scenes.flatMap(({ beats }) => beats);

export const toDraft = ({ title, scenes }: Script): DraftScript => ({
  title,
  scenes: scenes.map(({ title: sceneTitle, visualPlan, beats }) => ({
    title: sceneTitle,
    visualPlan,
    beats: beats.map(({ narration, visuals, onScreenText }) => ({
      narration,
      visuals,
      onScreenText,
    })),
  })),
});
