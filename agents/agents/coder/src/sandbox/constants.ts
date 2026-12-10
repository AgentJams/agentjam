import { fileURLToPath } from "node:url";
import type { ModelProvider } from "../pi/types.js";
import type { ProviderCredential } from "./types.js";

export const SANDBOX_USER = "user";

export const SANDBOX_HOME = `/home/${SANDBOX_USER}`;

export const REPO_DIRECTORY = `${SANDBOX_HOME}/repo`;

export const OUTPUTS_DIRECTORY = `${SANDBOX_HOME}/outputs`;

export const TRANSFER_DIRECTORY = `${SANDBOX_HOME}/.agentjam/transfer.git`;

export const REPO_SETUP_SCRIPT = ".agentjam/setup.sh";

// INVARIANT: holds the hash of the setup script that last ran to completion, which a snapshot keeps,
// so a sandbox booted from it runs the script again only once the script changes.
export const SETUP_HASH_PATH = `${SANDBOX_HOME}/.agentjam/setup-sha256`;

export const SETUP_LOG_PATH = `${SANDBOX_HOME}/.agentjam/setup.log`;

export const REPO_SETUP_TIMEOUT_MS = 10 * 60 * 1000;

// WARNING: git hands its -c options to hooks through the environment, and the global config, which
// snapshots keep, can route requests through a proxy, so commands that touch the transfer
// repository skip hooks and every config file but that repository's own.
export const ISOLATED_GIT =
  "GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git -c core.hooksPath=/dev/null";

export const TEMPLATE_NAME = process.env.E2B_TEMPLATE || "agentjam-coder";

export const TEMPLATE_BUILD_COMMAND =
  "pnpm --filter agentjam-coder template:build";

export const TEMPLATE_CPU_COUNT = 4;

export const TEMPLATE_MEMORY_MB = 8192;

export const TEMPLATE_DIRECTORY = fileURLToPath(
  new URL("../../template/", import.meta.url),
);

export const BAKED_FILES_IGNORED = ["**/__pycache__/**", "**/*.pyc"];

export const TOOLS_DIRECTORY = "/opt/agentjam";

export const DEV_DIRECTORY = `${TOOLS_DIRECTORY}/dev`;

export const EXTENSION_DIRECTORY = `${TOOLS_DIRECTORY}/extension`;

export const GATE_EXTENSION_PATH = `${EXTENSION_DIRECTORY}/gate.ts`;

export const TOOLS_VENV = `${TOOLS_DIRECTORY}/venv`;

export const BROWSERS_DIRECTORY = `${TOOLS_DIRECTORY}/browsers`;

export const PI_PACKAGE = "@earendil-works/pi-coding-agent@1.6.1";

export const AST_GREP_PACKAGE = "@ast-grep/cli@0.51.3";

export const UV_VERSION = "0.13.10";

export const SEMGREP_VERSION = "1.187.0";

export const PLAYWRIGHT_VERSION = "1.65.2";

export const GITLEAKS_VERSION = "8.30.1";

export const GITLEAKS_SHA256 =
  "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb";

export const MISE_VERSION = "2026.11.14";

export const MISE_SHA256 =
  "6fa596291e9758106f761fea4f8e7fac6c3e7ff4714d5c0b9a76e16068db14f6";

export const FFMPEG_BUILD = "autobuild-2026-11-30-12-45";

export const FFMPEG_RELEASE = "ffmpeg-n9.1-7-gb19b76de55-linux64-gpl-9.1";

export const FFMPEG_SHA256 =
  "1baa4ab43583a6c9882e7c7e61ed3bf16f8f09254c9a4265d616c30fe1fdf173";

const SANDBOX_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";

// WARNING: these are passed when the sandbox is created, since a template's environment variables
// only exist during its build. Node and Python Requests ship their own CA bundles, so they must be
// pointed at the system bundle, where E2B installs the CA its egress proxy uses to inject API keys.
export const SANDBOX_ENVS = {
  NODE_EXTRA_CA_CERTS: SANDBOX_CA_BUNDLE,
  REQUESTS_CA_BUNDLE: SANDBOX_CA_BUNDLE,
  PI_SKIP_VERSION_CHECK: "1",
  PI_TELEMETRY: "0",
};

export const PI_CGROUP = "/sys/fs/cgroup/agentjam-pi";

// WARNING: E2B caps the cgroup of every command just under the guest's memory, which lets a
// workload starve envd until the sandbox stops answering, so pi's own cgroup stops well below it.
export const PI_MEMORY_PERCENT = 75;

export const PI_MEMORY_GIB =
  (TEMPLATE_MEMORY_MB * PI_MEMORY_PERCENT) / 100 / 1024;

export const PI_CGROUP_SETUP =
  "echo +memory > /sys/fs/cgroup/cgroup.subtree_control && " +
  `mkdir -p ${PI_CGROUP} && ` +
  `echo $(( $(awk '/^MemTotal:/ { print $2 }' /proc/meminfo) * 1024 * ${PI_MEMORY_PERCENT} / 100 )) > ${PI_CGROUP}/memory.max`;

// WARNING: only root can move a process between cgroups, so pi is started as root, joins its
// cgroup, then becomes the sandbox's user in the same process, in the login shell E2B gives it.
// Root's shell parses pi's command, so it must not rely on `~` or the user's variables.
export const PI_CGROUP_LAUNCHER =
  `{ echo $$ > ${PI_CGROUP}/cgroup.procs; } 2>/dev/null; ` +
  `exec setpriv --reuid=${SANDBOX_USER} --regid=${SANDBOX_USER} --init-groups ` +
  `env HOME=${SANDBOX_HOME} USER=${SANDBOX_USER} LOGNAME=${SANDBOX_USER} ` +
  `bash -l -c 'exec "$0" "$@"'`;

export const PI_MEMORY_KILL_COUNT = `awk '$1 == "oom_kill" { print $2 }' ${PI_CGROUP}/memory.events 2>/dev/null || true`;

export const SANDBOX_TIMEOUT_MS = 75 * 60 * 1000;

// WARNING: a filesystem snapshot leaves out the sandbox's memory, so what's set aside on this tmpfs
// while the warm snapshot is taken stays out of the snapshot.
export const ASIDE_DIRECTORY = "/mnt/agentjam-aside";

export const KEPT_DIRECTORY = `${SANDBOX_HOME}/.agentjam/kept`;

export const MAX_SANDBOX_RECONNECTS = 2;

export const SANDBOX_RECONNECT_DELAY_MS = 5_000;

export const LOST_SANDBOX_MESSAGE =
  "The connection to the task's sandbox was lost and couldn't be restored.";

export const GIT_TIMEOUT_MS = 10 * 60 * 1000;

export const MERGE_HISTORY_DEPTH = 200;

export const PROVIDER_CREDENTIALS: Record<ModelProvider, ProviderCredential> = {
  openai: {
    host: "api.openai.com",
    header: "Authorization",
    valuePrefix: "Bearer ",
    secretName: "openai_api_key",
    environmentVariable: "OPENAI_API_KEY",
  },
  anthropic: {
    host: "api.anthropic.com",
    header: "x-api-key",
    valuePrefix: "",
    secretName: "anthropic_api_key",
    environmentVariable: "ANTHROPIC_API_KEY",
  },
  google: {
    host: "generativelanguage.googleapis.com",
    header: "x-goog-api-key",
    valuePrefix: "",
    secretName: "gemini_api_key",
    environmentVariable: "GEMINI_API_KEY",
  },
};
