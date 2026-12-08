import type { ModelMessage } from "ai";

/** A conversation an earlier attempt or task left, which a new model loop picks up from. */
export interface EarlierConversation {
  messages: ModelMessage[];
  /** Whether it's this task's own, cut short by a session that left, rather than that of the task it follows up on. */
  resumed: boolean;
}

export interface FollowUpOptions {
  /** Whether the task works in the same sandbox the conversation did, so the files it wrote are still there. */
  filesKept: boolean;
}
