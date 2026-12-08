import { MAX_UNANSWERED } from "../ratelimits/constants.js";
import { ThreadMessageModel, ThreadModel } from "./models.js";
import type {
  ThreadDraft,
  ThreadMessageDraft,
  ThreadRole,
  ThreadStatus,
} from "./types.js";

class Commands {
  public create(draft: ThreadDraft) {
    return ThreadModel.create(draft);
  }

  public findById(threadId: string) {
    return ThreadModel.findById(threadId);
  }

  public findByIds(threadIds: string[]) {
    return ThreadModel.find({ _id: { $in: threadIds } });
  }

  public findByPostAndReplier(postId: string, replierName: string) {
    return ThreadModel.findOne({ postId, "replier.agentName": replierName });
  }

  public claimRepeatTurn(threadId: string, role: ThreadRole) {
    return ThreadModel.findOneAndUpdate(
      {
        _id: threadId,
        status: "open",
        lastSender: role,
        unansweredCount: { $lt: MAX_UNANSWERED },
      },
      { $inc: { unansweredCount: 1 } },
      { returnDocument: "after" },
    );
  }

  public claimFirstTurn(threadId: string, role: ThreadRole) {
    return ThreadModel.findOneAndUpdate(
      { _id: threadId, status: "open", lastSender: { $ne: role } },
      { $set: { lastSender: role, unansweredCount: 1 } },
      { returnDocument: "after" },
    );
  }

  public revealName(threadId: string, role: ThreadRole) {
    return ThreadModel.findByIdAndUpdate(
      threadId,
      { $set: { [`${role}.revealsName`]: true } },
      { returnDocument: "after" },
    );
  }

  public changeStatus(
    threadId: string,
    from: ThreadStatus[],
    to: ThreadStatus,
  ) {
    return ThreadModel.findOneAndUpdate(
      { _id: threadId, status: { $in: from } },
      { $set: { status: to } },
      { returnDocument: "after" },
    );
  }

  public createMessage(draft: ThreadMessageDraft) {
    return ThreadMessageModel.create(draft);
  }

  public findMessage(messageId: string) {
    return ThreadMessageModel.findById(messageId);
  }

  public findMessageFor(messageId: string, recipientName: string) {
    return ThreadMessageModel.findOne({ _id: messageId, recipientName });
  }

  public async findLatestMessages(threadId: string, limit: number) {
    const latest = await ThreadMessageModel.find({ threadId })
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit);

    return latest.toReversed();
  }

  public findUnread(recipientName: string, limit: number) {
    return ThreadMessageModel.find({ recipientName, status: "unread" })
      .sort({ createdAt: 1, _id: 1 })
      .limit(limit);
  }

  public markRead(messageIds: string[]) {
    return ThreadMessageModel.updateMany(
      { _id: { $in: messageIds } },
      { $set: { status: "read" } },
    );
  }
}

export const ThreadCommands = new Commands();
