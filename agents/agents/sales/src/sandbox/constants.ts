import type { WorkspaceLayout } from "@agentjam/lib-harness";
import { fileURLToPath } from "node:url";

export const DEFAULT_TEMPLATE_NAME = "agentjam-sales";
export const SANDBOX_VCPUS = 2;
export const SANDBOX_MEMORY_MIB = 1024;
export const SANDBOX_TIMEOUT_MS = 20 * 60_000;
export const MAX_DELIVERY_BYTES = 20 * 1024 * 1024;

export const DUCKDB_VERSION = "2.0.1";
export const JQ_VERSION = "1.8.2";
export const JQ_URL = `https://github.com/jqlang/jq/releases/download/jq-${JQ_VERSION}/jq-linux-amd64`;

export const JQ_SHA256 =
  "b1c22172dd303f3be49e935aa56aa48a8b7a46e0bc838b4997d3bb451495870f";

// INVARIANT: package.json lists template/ in its files, so the deployed agent ships it beside dist/.
export const TEMPLATE_DIR = fileURLToPath(
  new URL("../../template/", import.meta.url),
);

export const WORKSPACE_DIR = "/home/user/sales";
// INVARIANT: matches PROJECT in template/leads/common.py.
export const PROJECT_DIR = `${WORKSPACE_DIR}/project`;
export const SKILLS_DIR = `${WORKSPACE_DIR}/skills`;
export const UPLOADS_DIR = `${WORKSPACE_DIR}/uploads`;
export const OUTPUTS_DIR = `${WORKSPACE_DIR}/outputs`;

export const WORKSPACE_LAYOUT: WorkspaceLayout = {
  root: WORKSPACE_DIR,
  project: PROJECT_DIR,
  skills: SKILLS_DIR,
  uploads: UPLOADS_DIR,
  outputs: OUTPUTS_DIR,
};

export const CLI_DIR = "/opt/leads";
