import { fileURLToPath } from "node:url";

// INVARIANT: package.json lists skills/ in its files, so the deployed agent ships it beside dist/.
export const PLAYBOOKS_DIR = fileURLToPath(
  new URL("../../skills/", import.meta.url),
);

// INVARIANT: each name is a directory of skills/, which tests/skills.test.ts checks.
export const INVESTIGATION_PLAYBOOKS = [
  "incident-triage",
  "log-analysis",
  "metric-analysis",
  "root-cause-analysis",
  "query-languages",
];

export const FEATURE_PLAYBOOKS = ["feature-planning"];

export const POSTMORTEM_PLAYBOOKS = [
  "postmortem-writing",
  "log-analysis",
  "metric-analysis",
];

export const GUIDE_MIME_TYPE = "text/markdown";
