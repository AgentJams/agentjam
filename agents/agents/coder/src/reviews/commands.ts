import { HandledFeedbackModel, ReviewWatchModel } from "./models.js";
import type {
  SubscribedPullRequest,
  WatchedPullRequest,
  WatchKey,
  WatchTarget,
} from "./types.js";

class Commands {
  public open(key: WatchKey, { expiresAt, ...target }: WatchTarget) {
    const now = new Date();

    return ReviewWatchModel.findOneAndUpdate(
      key,
      {
        $setOnInsert: {
          ...target,
          ...(expiresAt && { expiresAt }),
          nextCheckAt: now,
          activeAt: now,
          round: 0,
          rounds: [],
        },
      },
      { upsert: true, returnDocument: "after" },
    ).lean();
  }

  public find(key: WatchKey) {
    return ReviewWatchModel.findOne(key).lean();
  }

  public async isWatching(
    requester: string,
    { repository, repositoryId, number }: SubscribedPullRequest,
  ) {
    const now = new Date();

    const live = await ReviewWatchModel.exists({
      requester,
      pullRequest: number,
      endedAt: { $exists: false },
      $and: [
        { $or: [{ repositoryId }, { repository }] },
        {
          $or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: now } }],
        },
      ],
    });

    return live !== null;
  }

  public scheduleCheck(
    key: WatchKey,
    nextCheckAt: Date,
    repositoryId?: number,
  ) {
    return ReviewWatchModel.updateOne(key, {
      $set: {
        nextCheckAt,
        ...(repositoryId === undefined ? {} : { repositoryId }),
      },
    });
  }

  public recordActivity(
    repositoryId: number,
    pullRequest: number,
    nextCheckAt: Date,
  ) {
    return ReviewWatchModel.updateMany(
      { repositoryId, pullRequest, endedAt: { $exists: false } },
      { $set: { nextCheckAt } },
    );
  }

  public startRound(key: WatchKey, round: number, repositoryId: number) {
    const now = new Date();

    return ReviewWatchModel.updateOne(key, {
      $set: { round, repositoryId, roundStartedAt: now, activeAt: now },
    });
  }

  public abandonRound(key: WatchKey, previousRound: number) {
    return ReviewWatchModel.updateOne(key, {
      $set: { round: previousRound },
      $unset: { roundStartedAt: 1 },
    });
  }

  public saveRound(key: WatchKey, report: string) {
    return ReviewWatchModel.updateOne(key, { $push: { rounds: report } });
  }

  public finishRound(key: WatchKey, nextCheckAt: Date) {
    return ReviewWatchModel.updateOne(key, {
      $set: { nextCheckAt, activeAt: new Date() },
      $unset: { roundStartedAt: 1 },
    });
  }

  public end(key: WatchKey, repositoryId: number) {
    return ReviewWatchModel.updateOne(key, {
      $set: { endedAt: new Date(), repositoryId },
    });
  }

  public remove(key: WatchKey) {
    return ReviewWatchModel.deleteOne(key);
  }

  public async handledCommentIds(watched: WatchedPullRequest) {
    const handled = await HandledFeedbackModel.findOne(watched).lean();

    return new Set(handled?.commentIds ?? []);
  }

  public markHandled(watched: WatchedPullRequest, commentIds: string[]) {
    return HandledFeedbackModel.updateOne(
      watched,
      { $addToSet: { commentIds: { $each: commentIds } } },
      { upsert: true },
    );
  }
}

export const ReviewWatchCommands = new Commands();
