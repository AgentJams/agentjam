import { errorMessage } from "@agentjam/lib-errors";
import {
  TemplateCommands,
  TemplateServices,
  type SandboxTemplate,
} from "@agentjam/lib-harness";
import { Template } from "e2b";
import {
  AST_GREP_PACKAGE,
  BAKED_FILES_IGNORED,
  BROWSERS_DIRECTORY,
  DEV_DIRECTORY,
  EXTENSION_DIRECTORY,
  FFMPEG_BUILD,
  FFMPEG_RELEASE,
  FFMPEG_SHA256,
  GATE_EXTENSION_PATH,
  GITLEAKS_SHA256,
  GITLEAKS_VERSION,
  MISE_SHA256,
  MISE_VERSION,
  PI_PACKAGE,
  PLAYWRIGHT_VERSION,
  SEMGREP_VERSION,
  TEMPLATE_BUILD_COMMAND,
  TEMPLATE_CPU_COUNT,
  TEMPLATE_DIRECTORY,
  TEMPLATE_MEMORY_MB,
  TEMPLATE_NAME,
  TOOLS_VENV,
  UV_VERSION,
} from "./constants.js";

const GITLEAKS_ARCHIVE = `https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz`;

const MISE_BINARY = `https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/mise-v${MISE_VERSION}-linux-x64`;

const FFMPEG_ARCHIVE = `https://github.com/BtbN/FFmpeg-Builds/releases/download/${FFMPEG_BUILD}/${FFMPEG_RELEASE}.tar.xz`;

const installTools = [
  "corepack enable",
  `curl -LsSf https://astral.sh/uv/${UV_VERSION}/install.sh | env UV_INSTALL_DIR=/usr/local/bin sh`,
  "ln -sf /usr/bin/fdfind /usr/local/bin/fd",
  `curl -fsSL -o /tmp/gitleaks.tar.gz ${GITLEAKS_ARCHIVE} && echo "${GITLEAKS_SHA256}  /tmp/gitleaks.tar.gz" | sha256sum -c - && tar -xzf /tmp/gitleaks.tar.gz -C /usr/local/bin gitleaks && rm /tmp/gitleaks.tar.gz`,
  `curl -fsSL -o /usr/local/bin/mise ${MISE_BINARY} && echo "${MISE_SHA256}  /usr/local/bin/mise" | sha256sum -c - && chmod 755 /usr/local/bin/mise`,
  `curl -fsSL -o /tmp/ffmpeg.tar.xz ${FFMPEG_ARCHIVE} && echo "${FFMPEG_SHA256}  /tmp/ffmpeg.tar.xz" | sha256sum -c - && tar -xJf /tmp/ffmpeg.tar.xz -C /usr/local/bin --strip-components=2 ${FFMPEG_RELEASE}/bin/ffmpeg ${FFMPEG_RELEASE}/bin/ffprobe && rm /tmp/ffmpeg.tar.xz && ffmpeg -version > /dev/null`,
  `python3 -m venv ${TOOLS_VENV} && ${TOOLS_VENV}/bin/pip install --no-cache-dir semgrep==${SEMGREP_VERSION} playwright==${PLAYWRIGHT_VERSION}`,
  `ln -sf ${TOOLS_VENV}/bin/semgrep /usr/local/bin/semgrep`,
  `PLAYWRIGHT_BROWSERS_PATH=${BROWSERS_DIRECTORY} ${TOOLS_VENV}/bin/playwright install --with-deps chromium ffmpeg && chmod -R a+rX ${BROWSERS_DIRECTORY}`,
];

// WARNING: `dev` runs from a directory only root can write, so Python must not try to cache its
// bytecode there, and the last commands fail the build when the baked files didn't land where the
// `dev` command and pi's `-e` flag look for them.
const installDev = [
  `printf '#!/bin/sh\\nPYTHONDONTWRITEBYTECODE=1 exec python3 ${DEV_DIRECTORY}/dev.py "$@"\\n' > /usr/local/bin/dev && chmod 755 /usr/local/bin/dev`,
  "dev --help > /dev/null",
  `test -f ${GATE_EXTENSION_PATH}`,
];

export const SANDBOX_TEMPLATE = Template({
  fileContextPath: TEMPLATE_DIRECTORY,
  fileIgnorePatterns: BAKED_FILES_IGNORED,
})
  .fromNodeImage("24")
  .aptInstall([
    "git",
    "ripgrep",
    "build-essential",
    "python3",
    "python3-venv",
    "curl",
    "jq",
    "fd-find",
    "unzip",
    "xz-utils",
  ])
  .runCmd(installTools, { user: "root" })
  .npmInstall([PI_PACKAGE, AST_GREP_PACKAGE], { g: true })
  .copy("dev", `${DEV_DIRECTORY}/`, { user: "root" })
  .copy("extension", `${EXTENSION_DIRECTORY}/`, { user: "root" })
  .runCmd(installDev, { user: "root" });

export const TEMPLATE_RESOURCES = {
  cpuCount: TEMPLATE_CPU_COUNT,
  memoryMB: TEMPLATE_MEMORY_MB,
};

export const CODER_TEMPLATE: SandboxTemplate = {
  name: TEMPLATE_NAME,
  definition: SANDBOX_TEMPLATE,
  ...TEMPLATE_RESOURCES,
  directory: TEMPLATE_DIRECTORY,
  buildCommand: TEMPLATE_BUILD_COMMAND,
};

let tag: Promise<string> | undefined;

export const templateTag = () => (tag ??= TemplateServices.tag(CODER_TEMPLATE));

export const templateName = async () =>
  `${TEMPLATE_NAME}:${await templateTag()}`;

export const isTemplateBuilt = async () =>
  TemplateCommands.isBuilt(await templateName());

export const requireBuiltTemplate = async () => {
  const name = await templateName();

  const built = await isTemplateBuilt().catch((error: unknown) => {
    throw new Error(
      `Couldn't check that the sandbox template ${name} is built: ${errorMessage(error)}`,
      { cause: error },
    );
  });

  if (!built) {
    throw new Error(
      `The sandbox template ${name} isn't built, so no task could start a sandbox. ` +
        `Build it with \`${TEMPLATE_BUILD_COMMAND}\`, then start the agent again.`,
    );
  }
};
