import type { Delegate } from "@agentjam/sdk";

export const CODER_AGENT_NAME = "agentjam/coder";

export const IMPLEMENT_CHANGE_SKILL_NAME = "Implement Change";

export const CODER_DELEGATE: Delegate = {
  agent: CODER_AGENT_NAME,
  skill: IMPLEMENT_CHANGE_SKILL_NAME,
};

export const CODER_REPORT_ARTIFACT_KEY = "pull-request";

export const FIX_REPORT_FILE_NAME = "pull-request.md";

export const FIX_REPORT_ARTIFACT_KEY = "pull-request";
