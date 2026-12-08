import type { Scene } from "../script/types.js";
import {
  FINAL_RENDER,
  GRAIN_OPACITY,
  GRAINED_CRF,
  TARGET_LOUDNESS_LUFS,
  TRUE_PEAK_DBTP,
  WORKSPACE_DIR,
} from "./constants.js";
import type { RenderProfile } from "./types.js";

type SceneRef = Pick<Scene, "className">;

export const workspacePath = (path: string) => `${WORKSPACE_DIR}/${path}`;

export const sceneFile = ({ className }: SceneRef) => `scenes/${className}.py`;

export const styleFile = ({ className }: SceneRef) =>
  `styles/assigned/${className}.json`;

export const timelineFile = ({ className }: SceneRef) =>
  `timelines/${className}.json`;

export const auditFile = ({ className }: SceneRef) =>
  `audits/${className}.json`;

export const metricsFile = ({ className }: SceneRef) =>
  `metrics/${className}.json`;

export const renderedVideoFile = (
  { className }: SceneRef,
  { height, fps }: RenderProfile,
) => `media/videos/${className}/${height}p${fps}/${className}.mp4`;

export const renderCommand = (scene: SceneRef, profile: RenderProfile) =>
  [
    `rm -f ${timelineFile(scene)} ${auditFile(scene)} &&`,
    "manim render --disable_caching --progress_bar none --verbosity WARNING",
    `--resolution ${profile.width},${profile.height} --frame_rate ${profile.fps}`,
    `--media_dir media ${sceneFile(scene)} ${scene.className}`,
  ].join(" ");

export const metricsCommand = (scene: SceneRef, videoPath: string) =>
  `mkdir -p metrics && python quality/video_metrics.py ${videoPath} ${auditFile(scene)} ${metricsFile(scene)}`;

export const sheetFramesFile = (name: string) => `sheets/${name}.json`;

export const sheetFile = (name: string) => `sheets/${name}.jpg`;

export const contactSheetCommand = (name: string, videoPath: string) =>
  `python quality/contact_sheet.py ${videoPath} ${sheetFramesFile(name)} ${sheetFile(name)}`;

export const WORDS_FILE = "narration/words.json";
export const NARRATION_MANIFEST_FILE = "narration/manifest.json";

export const transcribeCommand = (beatIds: string[]) =>
  ["python quality/transcribe.py", ...beatIds].join(" ");

export const BOUNDARIES_FILE = "film/boundaries.json";

export const FILM_METRICS_FILE = "film/metrics.json";

export const filmGateCommand = (videoPath: string) =>
  `python quality/film_gate.py ${videoPath} ${BOUNDARIES_FILE} ${FILM_METRICS_FILE}`;

const grainFile = () =>
  `styles/textures/grain_none_${FINAL_RENDER.width}x${FINAL_RENDER.height}.png`;

const grainCommands = (inputPath: string, outputPath: string) => [
  `python styles/textures.py grain ${FINAL_RENDER.width} ${FINAL_RENDER.height}`,
  `ffmpeg -loglevel error -y -i ${inputPath} -loop 1 -i ${grainFile()} -filter_complex ` +
    `"[1:v]format=yuv420p[grain];[0:v][grain]blend=all_mode=overlay:all_opacity=${GRAIN_OPACITY}:shortest=1,format=yuv420p[video]" ` +
    `-map "[video]" -map 0:a -c:v libx264 -crf ${GRAINED_CRF} -preset medium -c:a copy ${outputPath}`,
];

export const stitchCommand = (
  videoPaths: string[],
  outputPath: string,
  grain: boolean,
) =>
  [
    "rm -rf stitch && mkdir stitch",
    ...videoPaths.flatMap((videoPath, index) => [
      `ffmpeg -loglevel error -y -i ${videoPath} -af apad -c:v copy -c:a aac -b:a 192k ` +
        `-shortest stitch/${index}.mp4`,
      `echo "file '${index}.mp4'" >> stitch/scenes.txt`,
    ]),
    "ffmpeg -loglevel error -y -f concat -safe 0 -i stitch/scenes.txt -c copy stitch/joined.mp4",
    ...(grain ? grainCommands("stitch/joined.mp4", "stitch/grained.mp4") : []),
    `python quality/master_audio.py stitch/${grain ? "grained" : "joined"}.mp4 ${outputPath} ` +
      `${TARGET_LOUDNESS_LUFS} ${TRUE_PEAK_DBTP}`,
  ].join(" && ");
