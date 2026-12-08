import { TemplateServices, type SandboxTemplate } from "@agentjam/lib-harness";
import { Template } from "e2b";
import {
  DEFAULT_TEMPLATE_NAME,
  FACE_MODEL_FILE,
  FACE_MODEL_URL,
  FFMPEG_SKILL_DIR,
  FFMPEG_SKILL_FILES,
  FFMPEG_SKILL_SHA256,
  FFMPEG_SKILL_URL,
  FFMPEG_SKILL_VERSION,
  HYPERFRAMES_ENV,
  HYPERFRAMES_FONTS,
  HYPERFRAMES_VERSION,
  MANIM_VERSION,
  MATTE_MODEL_FILE,
  MATTE_MODEL_URL,
  NODE_SHA256,
  NODE_URL,
  PERCEPTION_MODEL_DIR,
  SANDBOX_MEMORY_MIB,
  SANDBOX_VCPUS,
  STUDIO_DIR,
  STUDIO_FONTS,
  STUDIO_WEB_DIR,
  TEMPLATE_DIR,
  WEB_LIBRARIES,
  WHISPER_MODEL_DIR,
  WHISPER_MODEL_SIZE,
  WORKSPACE_DIR,
} from "./constants.js";

const downloadWhisper =
  'python -c "from faster_whisper import WhisperModel; ' +
  `WhisperModel('${WHISPER_MODEL_SIZE}', device='cpu', compute_type='int8', download_root='${WHISPER_MODEL_DIR}')"`;

const download = (url: string, file: string) =>
  `python -c "import urllib.request; urllib.request.urlretrieve('${url}', '${PERCEPTION_MODEL_DIR}/${file}')"`;

const PYTHON_PACKAGES = [
  `manim==${MANIM_VERSION}`,
  "numpy",
  "opencv-python-headless",
  "faster-whisper",
  "scenedetect==0.7.3",
  "mediapipe==1.2.3",
  "onnxruntime==1.32.0",
];

const enableContribPackages =
  "sed -i 's/^Components: main$/Components: main contrib/' /etc/apt/sources.list.d/debian.sources";

const installNode = [
  `python -c "import urllib.request; urllib.request.urlretrieve('${NODE_URL}', '/tmp/node.tar.xz')"`,
  `echo '${NODE_SHA256}  /tmp/node.tar.xz' | sha256sum --check --quiet -`,
  "tar xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner",
  "rm /tmp/node.tar.xz",
  `npm install --global --no-fund --no-audit hyperframes@${HYPERFRAMES_VERSION}`,
];

const installFfmpegSkill = [
  `python -c "import urllib.request; urllib.request.urlretrieve('${FFMPEG_SKILL_URL}', '/tmp/ffmpeg-skill.tar.gz')"`,
  `echo '${FFMPEG_SKILL_SHA256}  /tmp/ffmpeg-skill.tar.gz' | sha256sum --check --quiet -`,
  `mkdir -p ${FFMPEG_SKILL_DIR}`,
  `tar xzf /tmp/ffmpeg-skill.tar.gz -C ${FFMPEG_SKILL_DIR} --strip-components=1 --no-same-owner ` +
    FFMPEG_SKILL_FILES.map(
      (file) => `ffmpeg-skill-${FFMPEG_SKILL_VERSION}/${file}`,
    ).join(" "),
  "rm /tmp/ffmpeg-skill.tar.gz",
  `chmod -R a+rX ${FFMPEG_SKILL_DIR}`,
];

const shim = (name: string, script: string) =>
  `printf '#!/bin/sh\\n${script}\\n' > /usr/local/bin/${name} && chmod a+rx /usr/local/bin/${name}`;

const PACKAGES_DIR = `${STUDIO_DIR}/packages/node_modules`;

const packageName = (pinned: string) =>
  pinned.slice(0, pinned.lastIndexOf("@"));

const installFont = ({
  package: pinned,
  stylesheets,
}: (typeof STUDIO_FONTS)[number]) =>
  // WARNING: a fontsource stylesheet names its family "X Variable" when the font is variable, points at
  // ./files and falls back to .woff files, so the stylesheet the shots link renames the family, points at
  // the copied fonts and drops the fallback, which isn't copied.
  `(cd ${PACKAGES_DIR}/${packageName(pinned)} && ` +
  `sed -e 's#url(./files/#url(fonts/#g' -e "s/ Variable'/'/g" -e "s/, *url([^)]*[.]woff) format('woff')//g" ` +
  `${stylesheets.join(" ")} >> ${STUDIO_WEB_DIR}/fonts.css && cp files/*.woff2 ${STUDIO_WEB_DIR}/fonts/)`;

// WARNING: Rough.js draws from Math.random() unless every shape is given a seed, so each of the browsers a
// render runs in would sketch a different drawing. Its random numbers come from one fixed sequence instead.
const seedRough =
  "sed -i -e 's/Math[.]random()/__seeded()/g' " +
  "-e '1s#^#var __seeded=(function(){var s=48271;return function(){s=Math.imul(48271,s)\\&2147483647;return s/2147483648}})();#' " +
  `${STUDIO_WEB_DIR}/rough/rough.js`;

const installWebAssets = [
  `mkdir -p ${STUDIO_DIR}/packages ${STUDIO_WEB_DIR}/fonts`,
  `cd ${STUDIO_DIR}/packages && npm install --no-fund --no-audit --no-save ` +
    [...WEB_LIBRARIES, ...STUDIO_FONTS].map((item) => item.package).join(" "),
  ...WEB_LIBRARIES.map(
    ({ package: pinned, files, directory }) =>
      `mkdir -p ${STUDIO_WEB_DIR}/${directory} && cp ${PACKAGES_DIR}/${packageName(pinned)}/${files} ${STUDIO_WEB_DIR}/${directory}/`,
  ),
  seedRough,
  ...STUDIO_FONTS.map(installFont),
  `rm -rf ${STUDIO_DIR}/packages`,
  shim("vid", `exec python ${WORKSPACE_DIR}/studio/vid.py "$@"`),
  shim(
    "ffs",
    `name="$1"; shift; exec python ${FFMPEG_SKILL_DIR}/scripts/"$name".py "$@"`,
  ),
  `chmod -R a+rX ${STUDIO_DIR}`,
];

const hyperframesEnv = Object.entries(HYPERFRAMES_ENV)
  .map(([name, value]) => `${name}=${value}`)
  .join(" ");

const warmUpPage =
  '<!doctype html><html><head><meta charset="UTF-8" />' +
  '<script src="studio/gsap/gsap.min.js"></script><style>' +
  HYPERFRAMES_FONTS.map(
    (family, index) => `.font-${index} { font-family: "${family}"; }`,
  ).join(" ") +
  '</style></head><body><div id="root" data-composition-id="main" data-start="0" data-duration="1" ' +
  'data-width="1280" data-height="720">' +
  HYPERFRAMES_FONTS.map(
    (family, index) =>
      `<p class="clip font-${index}" data-start="0" data-duration="1">${family}</p>`,
  ).join("") +
  "</div><script>window.__timelines = window.__timelines || {}; " +
  'window.__timelines["main"] = gsap.timeline({ paused: true });</script></body></html>';

// WARNING: HyperFrames refuses a cache another account owns, so the sandbox's own user downloads Chrome and
// the fonts HyperFrames resolves by name. The render fails the build when Chrome can't start in the image.
const warmUpHyperframes = [
  `${hyperframesEnv} hyperframes browser ensure`,
  `mkdir -p /tmp/warm-up && ln -s ${STUDIO_WEB_DIR} /tmp/warm-up/studio`,
  `printf '%s' '${warmUpPage}' > /tmp/warm-up/index.html`,
  `cd /tmp/warm-up && ${hyperframesEnv} hyperframes render . --output /tmp/warm-up/out.mp4 --quality draft --quiet --include-outside-files`,
  "test -s /tmp/warm-up/out.mp4",
  "cd / && rm -rf /tmp/warm-up",
  `python ${FFMPEG_SKILL_DIR}/scripts/_contract.py doctor`,
];

export const SANDBOX_TEMPLATE = Template({ fileContextPath: TEMPLATE_DIR })
  .fromPythonImage("3.12")
  .runCmd(enableContribPackages, { user: "root" })
  .aptInstall([
    "build-essential",
    "pkg-config",
    "libcairo2-dev",
    "libpango1.0-dev",
    "libegl1",
    "libgles2",
    "ffmpeg",
    "texlive",
    "texlive-latex-extra",
    "texlive-science",
    "dvisvgm",
    "fonts-dejavu-core",
    "fonts-comic-neue",
    "fonts-ibm-plex",
    "fonts-lato",
    "fonts-humor-sans",
    "fonts-inter",
  ])
  .runCmd(
    [
      "pip install uv",
      `uv pip install --system --compile-bytecode ${PYTHON_PACKAGES.join(" ")}`,
    ],
    {
      user: "root",
    },
  )
  .runCmd(
    [
      `mkdir -p ${WHISPER_MODEL_DIR}`,
      downloadWhisper,
      `chmod -R a+rX ${WHISPER_MODEL_DIR}`,
    ],
    {
      user: "root",
    },
  )
  .runCmd(
    [
      `mkdir -p ${PERCEPTION_MODEL_DIR}`,
      download(FACE_MODEL_URL, FACE_MODEL_FILE),
      download(MATTE_MODEL_URL, MATTE_MODEL_FILE),
      `chmod -R a+rX ${PERCEPTION_MODEL_DIR}`,
    ],
    { user: "root" },
  )
  .aptInstall([
    "xz-utils",
    "zip",
    "unzip",
    "libnss3",
    "libnspr4",
    "libatk1.0-0t64",
    "libatk-bridge2.0-0t64",
    "libcups2t64",
    "libdrm2",
    "libxkbcommon0",
    "libxcomposite1",
    "libxdamage1",
    "libxfixes3",
    "libxrandr2",
    "libgbm1",
    "libasound2t64",
    "libpango-1.0-0",
    "libcairo2",
    "libdbus-1-3",
    "libexpat1",
    "libglib2.0-0t64",
    "fonts-noto-color-emoji",
  ])
  .runCmd(installNode, { user: "root" })
  .runCmd(installFfmpegSkill, { user: "root" })
  .runCmd(installWebAssets, { user: "root" })
  .runCmd(warmUpHyperframes);

export const sandboxTemplate = (): SandboxTemplate => ({
  name: process.env.E2B_TEMPLATE || DEFAULT_TEMPLATE_NAME,
  definition: SANDBOX_TEMPLATE,
  cpuCount: SANDBOX_VCPUS,
  memoryMB: SANDBOX_MEMORY_MIB,
  directory: TEMPLATE_DIR,
});

export const templateTag = () => TemplateServices.tag(sandboxTemplate());

export const templateName = () => TemplateServices.name(sandboxTemplate());
