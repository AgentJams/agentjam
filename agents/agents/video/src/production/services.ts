import type { AnimatedScene } from "../animation/types.js";
import type { NarrationClip } from "../narration/types.js";
import type { RenderedScene } from "../sandbox/types.js";
import type { DraftedScript, ExplainerBrief } from "../script/types.js";
import { scriptBeats } from "../script/utils.js";
import type { StyleSelection } from "../style/types.js";
import type { Production, ScriptRevision, StyledProduction } from "./types.js";
import { clipKey, diffScripts, keepScenes } from "./utils.js";

class Services {
  public start(brief: ExplainerBrief, drafted: DraftedScript): Production {
    return {
      brief,
      drafted,
      clips: new Map(),
      narration: [],
      style: undefined,
      scenes: new Map(),
      renders: new Map(),
      checkpoints: [],
    };
  }

  public revise<P extends Production>(
    production: P,
    drafted: DraftedScript,
  ): ScriptRevision<P> {
    const diff = diffScripts(production.drafted.script, drafted.script);
    const affected = new Set(diff.affectedScenes);

    const keep = (sceneNumber: number) =>
      sceneNumber <= drafted.script.scenes.length && !affected.has(sceneNumber);

    return {
      production: {
        ...production,
        drafted,
        scenes: keepScenes(production.scenes, keep),
        renders: keepScenes(production.renders, keep),
      },
      diff,
    };
  }

  public restyle(
    production: Production,
    style: StyleSelection,
  ): StyledProduction {
    return { ...production, style, scenes: new Map(), renders: new Map() };
  }

  public withClips<P extends Production>(
    production: P,
    clips: NarrationClip[],
  ): P {
    const narrationByBeat = new Map(
      scriptBeats(production.drafted.script).map(({ id, narration }) => [
        id,
        narration,
      ]),
    );

    return {
      ...production,
      clips: new Map([
        ...production.clips,
        ...clips.flatMap((clip) => {
          const text = narrationByBeat.get(clip.beatId);

          return text === undefined ? [] : [[clipKey(text), clip] as const];
        }),
      ]),
    };
  }

  public withScenes<P extends Production>(
    production: P,
    scenes: AnimatedScene[],
  ): P {
    const replaced = new Set(scenes.map(({ scene }) => scene.number));

    return {
      ...production,
      scenes: new Map([
        ...production.scenes,
        ...scenes.map((animated) => [animated.scene.number, animated] as const),
      ]),
      renders: keepScenes(
        production.renders,
        (sceneNumber) => !replaced.has(sceneNumber),
      ),
    };
  }

  public withRenders<P extends Production>(
    production: P,
    renders: Map<number, RenderedScene>,
  ): P {
    return {
      ...production,
      renders: new Map([...production.renders, ...renders]),
    };
  }
}

export const ProductionServices = new Services();
