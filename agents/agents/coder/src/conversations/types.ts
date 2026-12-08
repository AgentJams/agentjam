import type { CONVERSATION_PURPOSES } from "./constants.js";

/**
 * Why the agent opened a pull request: for a change a requester asked for, to fix the default
 * branch's failing CI, or as a maintenance run's one pull request.
 */
export type ConversationPurpose = (typeof CONVERSATION_PURPOSES)[number];

/** A pull request the agent opened, and the pi session of the task that opened it. */
export interface OpenedConversation {
  principal: string;
  repositoryId: number;
  pullRequest: number;
  sessionId: string;
  branch: string;
  purpose: ConversationPurpose;
}

export interface ConversationKey {
  principal: string;
  repositoryId: number;
  pullRequest: number;
}

export interface ConversationKind {
  principal: string;
  repositoryId: number;
  purpose: ConversationPurpose;
}
