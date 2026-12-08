import { PullRequestConversationModel } from "./models.js";
import type {
  ConversationKey,
  ConversationKind,
  OpenedConversation,
} from "./types.js";

class Commands {
  public record({
    principal,
    repositoryId,
    pullRequest,
    ...opened
  }: OpenedConversation) {
    return PullRequestConversationModel.updateOne(
      { principal, repositoryId, pullRequest },
      // INVARIANT: only an insert writes a conversation, so the task that opened a pull request
      // stays its opener however many later tasks push to it.
      { $setOnInsert: { ...opened, openedAt: new Date() } },
      { upsert: true },
    );
  }

  public find({ principal, repositoryId, pullRequest }: ConversationKey) {
    return PullRequestConversationModel.findOne({
      principal,
      repositoryId,
      pullRequest,
    });
  }

  public findLatest({ principal, repositoryId, purpose }: ConversationKind) {
    return PullRequestConversationModel.findOne({
      principal,
      repositoryId,
      purpose,
    }).sort({ openedAt: -1 });
  }
}

export const ConversationCommands = new Commands();
