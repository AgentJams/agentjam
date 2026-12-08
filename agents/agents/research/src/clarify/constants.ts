export const MAX_QUESTION_CHARS = 600;

export const MAX_ANSWER_CHARS = 4000;

// WARNING: the sandbox is paused and the task's clock stopped while the requester answers, so the wait costs nothing but can't be open-ended.
export const ASK_TIMEOUT_MS = 10 * 60_000;

export const NO_ANSWER =
  "No answer came. Go on with the most likely reading of the brief, and say in the report which reading you took.";
