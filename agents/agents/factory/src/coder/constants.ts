import type { Delegate } from "@agentjam/sdk";
import type { Confidence } from "./types.js";

export const CODER_AGENT_NAME = "agentjam/coder";

export const INVESTIGATE_SKILL_NAME = "Investigate";

export const IMPLEMENT_CHANGE_SKILL_NAME = "Implement Change";

export const PLAN_CHANGE_SKILL_NAME = "Plan Change";

export const EXPLORE_REPOSITORY_SKILL_NAME = "Explore Repository";

export const REVIEW_PULL_REQUEST_SKILL_NAME = "Review Pull Request";

export const MONITOR_REVIEWS_SKILL_NAME = "Monitor Pull Request Reviews";

export const REVIEW_FEEDBACK_TRIGGER_NAME = "review_feedback";

export const INVESTIGATE_DELEGATE: Delegate = {
  agent: CODER_AGENT_NAME,
  skill: INVESTIGATE_SKILL_NAME,
};

export const IMPLEMENT_CHANGE_DELEGATE: Delegate = {
  agent: CODER_AGENT_NAME,
  skill: IMPLEMENT_CHANGE_SKILL_NAME,
};

export const PLAN_CHANGE_DELEGATE: Delegate = {
  agent: CODER_AGENT_NAME,
  skill: PLAN_CHANGE_SKILL_NAME,
};

export const EXPLORE_REPOSITORY_DELEGATE: Delegate = {
  agent: CODER_AGENT_NAME,
  skill: EXPLORE_REPOSITORY_SKILL_NAME,
};

export const REVIEW_PULL_REQUEST_DELEGATE: Delegate = {
  agent: CODER_AGENT_NAME,
  skill: REVIEW_PULL_REQUEST_SKILL_NAME,
};

// INVARIANT: a pull request the factory has the coder open is one conversation with the coder:
// Implement Change waits for its CI and subscribes the factory to its review feedback, which Monitor
// Pull Request Reviews addresses on the task's accounts, so this one delegate covers both.
export const PULL_REQUEST_DELEGATES: Delegate[] = [IMPLEMENT_CHANGE_DELEGATE];

// INVARIANT: the coder agent's one-off Implement Change subscribes its requester to the pull
// request's review feedback for this many days.
export const REVIEW_SUBSCRIPTION_DAYS = 14;

export const INVESTIGATION_ARTIFACT_KEY = "investigation";

export const INVESTIGATION_FILE_NAME = "investigation.json";

export const INVESTIGATION_REPORT_ARTIFACT_KEY = "investigation-report";

export const INVESTIGATION_REPORT_FILE_NAME = "investigation.md";

export const PULL_REQUEST_ARTIFACT_KEY = "pull-request";

export const PLAN_FILE_NAME = "plan.json";

export const PLAN_REPORT_FILE_NAME = "plan.md";

export const ANSWER_FILE_NAME = "answer.md";

export const REVIEW_ARTIFACT_KEY = "review";

// INVARIANT: the coder agent copies a task's attachments to /home/user/task/attachments/<name>, and
// unpacks the one named evidence.zip at /home/user/task/evidence/.
export const CODER_EVIDENCE_DIR = "/home/user/task/evidence";

export const CONFIDENCE_RANKS: Record<Confidence, number> = {
  low: 0,
  medium: 1,
  high: 2,
};

export const PULL_REQUEST_URL_PATTERN =
  /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)/;
