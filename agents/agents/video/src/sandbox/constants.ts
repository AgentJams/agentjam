import { fileURLToPath } from "node:url";
import type { RenderProfile } from "./types.js";

export const DEFAULT_TEMPLATE_NAME = "agentjam-video";
export const MANIM_VERSION = "0.22.1";
export const SANDBOX_VCPUS = 8;
export const SANDBOX_MEMORY_MIB = 8192;
export const SANDBOX_TIMEOUT_MS = 55 * 60_000;

export const UNTAGGED_KEPT_METADATA = { keepable: "true" };

export const WORKSPACE_DIR = "/home/user/video";

export const OUTPUTS_DIR = `${WORKSPACE_DIR}/outputs`;

export const WORKSPACE_LAYOUT = {
  root: WORKSPACE_DIR,
  project: WORKSPACE_DIR,
  skills: `${WORKSPACE_DIR}/skills`,
  uploads: `${WORKSPACE_DIR}/uploads`,
  outputs: OUTPUTS_DIR,
};

export const COMMAND_ENVS = { PYTHONPATH: WORKSPACE_DIR, NO_COLOR: "1" };

export const TEMPLATE_DIR = fileURLToPath(
  new URL("../../template/", import.meta.url),
);

export const HELPER_FILES = [
  "narrated_scene.py",
  "styles/__init__.py",
  "styles/textures.py",
  "styles/hand.py",
  "styles/pixel.py",
  "quality/frames.py",
  "quality/video_metrics.py",
  "quality/film_gate.py",
  "quality/contact_sheet.py",
  "quality/transcribe.py",
  "quality/master_audio.py",
  "editing/speech.py",
  "editing/analyze.py",
  "editing/perception.py",
  "studio/common.py",
  "studio/footage.py",
  "studio/matte.py",
  "studio/matte_worker.py",
  "studio/plate.py",
  "studio/sheet.py",
  "studio/shot.py",
  "studio/project.py",
  "studio/probe.mjs",
  "studio/kit.js",
  "studio/check.py",
  "studio/assemble.py",
  "studio/clips.py",
  "studio/vid.py",
];

// INVARIANT: these match MODEL_DIR and MODEL_SIZE in template/quality/transcribe.py.
export const WHISPER_MODEL_DIR = "/opt/whisper";
export const WHISPER_MODEL_SIZE = "small";

// INVARIANT: these match FACE_MODEL in template/editing/perception.py and MODEL in template/studio/matte_worker.py.
export const PERCEPTION_MODEL_DIR = "/opt/models";
export const FACE_MODEL_FILE = "blaze_face_short_range.tflite";
export const MATTE_MODEL_FILE = "rvm_mobilenetv3_fp32.onnx";

export const FACE_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite";

export const MATTE_MODEL_URL =
  "https://github.com/PeterL1n/RobustVideoMatting/releases/download/v1.0.0/rvm_mobilenetv3_fp32.onnx";

export const NODE_VERSION = "22.23.4";

export const NODE_SHA256 =
  "1805bcd35e6815559bd2eb97db438d3fdb0eb3a5e6a977b7c1badca76337e9ce";

export const NODE_URL = `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz`;

// INVARIANT: these match STUDIO and HYPERFRAMES_ROOT in template/studio/common.py.
export const STUDIO_DIR = "/opt/studio";
export const STUDIO_WEB_DIR = `${STUDIO_DIR}/web`;
export const HYPERFRAMES_ROOT = "/usr/local/lib/node_modules/hyperframes";

// WARNING: HyperFrames is pre-1.0 and releases daily. The studio scripts drive its CLI's JSON and its
// runtime's globals, so check them against a new version before changing this pin.
export const HYPERFRAMES_VERSION = "0.9.96";

// INVARIANT: matches FFMPEG_SKILL in template/studio/common.py.
export const FFMPEG_SKILL_DIR = "/opt/ffmpeg-skill";
export const FFMPEG_SKILL_VERSION = "4.7.1";

export const FFMPEG_SKILL_SHA256 =
  "1ed1f10595f537d4174d23509990f2970b61bd53421114d918bf7d959dc1e45e";

export const FFMPEG_SKILL_URL = `https://github.com/kajisho5/ffmpeg-skill/archive/refs/tags/v${FFMPEG_SKILL_VERSION}.tar.gz`;

export const FFMPEG_SKILL_FILES = [
  "SKILL.md",
  "LICENSE",
  "package.json",
  "references",
  "scripts",
  "templates",
  "assets",
];

export const WEB_LIBRARIES = [
  { package: "gsap@3.15.0", files: "dist/*.min.js", directory: "gsap" },
  {
    package: "animejs@4.5.0",
    files: "dist/bundles/anime.umd.min.js",
    directory: "anime",
  },
  { package: "d3@7.9.2", files: "dist/d3.min.js", directory: "d3" },
  { package: "roughjs@4.6.6", files: "bundled/rough.js", directory: "rough" },
];

const FONTSOURCE_VERSION = "5.3.0";

const variableFont = (family: string) => ({
  family,
  package: `@fontsource-variable/${family.toLowerCase().replaceAll(" ", "-")}@${FONTSOURCE_VERSION}`,
  stylesheets: ["index.css"],
});

const staticFont = (family: string, weights = [400]) => ({
  family,
  package: `@fontsource/${family.toLowerCase().replaceAll(" ", "-")}@${FONTSOURCE_VERSION}`,
  stylesheets: weights.map((weight) => `${weight}.css`),
});

// INVARIANT: these are the only families a shot can set type in. The template writes an @font-face for
// each into the stylesheet every shot links, so the page never depends on a font it has to fetch.
export const STUDIO_FONTS = [
  staticFont("Anton"),
  staticFont("Archivo Black"),
  staticFont("Bebas Neue"),
  staticFont("League Gothic"),
  variableFont("Big Shoulders Display"),
  variableFont("Oswald"),
  variableFont("Syne"),
  variableFont("Unbounded"),
  variableFont("Inter"),
  variableFont("Montserrat"),
  variableFont("Outfit"),
  variableFont("Nunito"),
  variableFont("Roboto"),
  variableFont("Open Sans"),
  variableFont("DM Sans"),
  variableFont("Figtree"),
  variableFont("Geist"),
  variableFont("Instrument Sans"),
  variableFont("Manrope"),
  variableFont("Plus Jakarta Sans"),
  variableFont("Sora"),
  variableFont("Space Grotesk"),
  variableFont("Bricolage Grotesque"),
  staticFont("Lato", [400, 700, 900]),
  staticFont("Poppins", [400, 500, 600, 700, 800]),
  staticFont("DM Serif Display"),
  staticFont("Instrument Serif"),
  variableFont("Fraunces"),
  variableFont("Lora"),
  variableFont("EB Garamond"),
  variableFont("Playfair Display"),
  staticFont("Permanent Marker"),
  variableFont("Caveat"),
  staticFont("Space Mono", [400, 700]),
  staticFont("IBM Plex Mono", [400, 600]),
  variableFont("JetBrains Mono"),
  variableFont("Source Code Pro"),
];

// WARNING: HyperFrames also resolves these families by name when a shot's own CSS names one, fetching
// them once into its cache. The template build fetches them, because the sandbox can't.
export const HYPERFRAMES_FONTS = [
  "Inter",
  "Montserrat",
  "Outfit",
  "Nunito",
  "Oswald",
  "League Gothic",
  "Archivo Black",
  "Space Mono",
  "IBM Plex Mono",
  "JetBrains Mono",
  "EB Garamond",
  "Playfair Display",
  "Source Code Pro",
  "Roboto",
  "Open Sans",
  "Lato",
  "Poppins",
];

// INVARIANT: matches HYPERFRAMES_ENV in template/studio/common.py, which runs HyperFrames in the sandbox.
export const HYPERFRAMES_ENV = {
  HYPERFRAMES_TELEMETRY_DISABLED: "1",
  DO_NOT_TRACK: "1",
  HYPERFRAMES_SKIP_SKILLS: "1",
  HYPERFRAMES_NO_UPDATE_CHECK: "1",
  HYPERFRAMES_NO_AUTO_INSTALL: "1",
  HYPERFRAMES_NO_OPTIONAL_INSTALL: "1",
};

export const PREVIEW_RENDER: RenderProfile = {
  width: 854,
  height: 480,
  fps: 15,
  timeoutMs: 4 * 60_000,
};

export const FINAL_RENDER: RenderProfile = {
  width: 1920,
  height: 1080,
  fps: 30,
  timeoutMs: 15 * 60_000,
};

export const TARGET_LOUDNESS_LUFS = -14;
export const TRUE_PEAK_DBTP = -1.5;
export const GRAIN_OPACITY = 0.12;
export const GRAINED_CRF = 16;

export const SHEET_TIMEOUT_MS = 60_000;
export const METRICS_TIMEOUT_MS = 2 * 60_000;
export const TRANSCRIBE_TIMEOUT_MS = 10 * 60_000;
export const FILM_GATE_TIMEOUT_MS = 5 * 60_000;
export const STITCH_TIMEOUT_MS = 10 * 60_000;
export const MAX_COMMAND_OUTPUT_CHARS = 4000;
export const MAX_SHELL_OUTPUT_HEAD_CHARS = 2000;
export const MAX_SHELL_OUTPUT_TAIL_CHARS = 6000;
export const MAX_VIDEO_BYTES = 5 * 1024 ** 3;
