import type { WorkspaceLayout } from "@agentjam/lib-harness";
import { fileURLToPath } from "node:url";

export const DEFAULT_TEMPLATE_NAME = "agentjam-factory";

export const SANDBOX_VCPUS = 2;

export const SANDBOX_MEMORY_MIB = 4096;

export const SANDBOX_TIMEOUT_MS = 45 * 60_000;

export const MAX_DELIVERY_BYTES = 50 * 1024 * 1024;

// INVARIANT: package.json lists template/ in its files, so the deployed agent ships it beside dist/.
export const TEMPLATE_DIR = fileURLToPath(
  new URL("../../template/", import.meta.url),
);

export const WORKSPACE_DIR = "/home/user/investigation";

// INVARIANT: commands run in the case directory, where `obs` reads the evidence from `evidence/`,
// as EVIDENCE in template/obs/common.py has it.
export const WORKSPACE_LAYOUT: WorkspaceLayout = {
  root: WORKSPACE_DIR,
  project: `${WORKSPACE_DIR}/case`,
  skills: `${WORKSPACE_DIR}/skills`,
  uploads: `${WORKSPACE_DIR}/uploads`,
  outputs: `${WORKSPACE_DIR}/outputs`,
};

// INVARIANT: a task may open a sandbox for its evidence and another for its postmortem, so each is tagged
// with its kind, and evidence and postmortems with their incident, so a follow-up takes over only its own.
export const EVIDENCE_SANDBOX_TAGS = { kind: "evidence" };

export const POSTMORTEM_SANDBOX_TAGS = { kind: "postmortem" };

export const DIGEST_SANDBOX_TAGS = { kind: "digest" };

export const PYTHON_VERSION = "3.12";

// WARNING: each pin was checked to exist with `pip index versions`, and the five were installed
// together on Python 3.12. Check a new version the same way before changing one.
export const PYTHON_PACKAGES = [
  "duckdb==2.0.1",
  "duckdb-cli==2.0.1",
  "pandas==3.1.1",
  "matplotlib==3.11.2",
  "drain3==0.9.11",
];

export const JQ_VERSION = "1.8.2";

export const JQ_SHA256 =
  "b1c22172dd303f3be49e935aa56aa48a8b7a46e0bc838b4997d3bb451495870f";

export const JQ_URL = `https://github.com/jqlang/jq/releases/download/jq-${JQ_VERSION}/jq-linux-amd64`;

// INVARIANT: `obs.py` imports the other files as modules beside it, so the template copies every
// file listed here into this one directory. tests/sandbox.test.ts checks the list against template/obs.
export const OBS_DIR = "/opt/obs";

export const OBS_FILES = [
  "obs.py",
  "common.py",
  "timeline.py",
  "spike.py",
  "cluster.py",
  "fingerprint.py",
  "correlate.py",
  "chart.py",
];
