import type { SplitPullRequest } from "../splits/types.js";
import type { Change } from "../steering/types.js";
import { TaskCheckpointModel } from "./models.js";
import type {
  CodedChange,
  PostedReview,
  PublishedResult,
  PushedChanges,
  SandboxCheckpoint,
  TaskKey,
} from "./types.js";

class Commands {
  public find({ requester, taskId }: TaskKey) {
    return TaskCheckpointModel.findOne({ requester, taskId }).lean();
  }

  public saveSandbox(
    { requester, taskId }: TaskKey,
    sandbox: SandboxCheckpoint,
  ) {
    return TaskCheckpointModel.updateOne(
      { requester, taskId },
      { $set: sandbox },
      { upsert: true },
    );
  }

  public savePush({ requester, taskId }: TaskKey, pushed: PushedChanges) {
    return TaskCheckpointModel.updateOne(
      { requester, taskId },
      { $set: pushed },
    );
  }

  public saveCoded({ requester, taskId }: TaskKey, coded: CodedChange) {
    return TaskCheckpointModel.updateOne(
      { requester, taskId },
      { $set: coded },
    );
  }

  public savePullRequests(
    { requester, taskId }: TaskKey,
    pullRequests: SplitPullRequest[],
  ) {
    return TaskCheckpointModel.updateOne(
      { requester, taskId },
      { $set: { pullRequests } },
    );
  }

  public savePushedSha({ requester, taskId }: TaskKey, pushedSha: string) {
    return TaskCheckpointModel.updateOne(
      { requester, taskId },
      { $set: { pushedSha } },
    );
  }

  public saveResult(
    { requester, taskId }: TaskKey,
    { result, pullRequest }: PublishedResult,
  ) {
    return TaskCheckpointModel.updateOne(
      { requester, taskId },
      { $set: { result, pullRequest } },
    );
  }

  public saveReview({ requester, taskId }: TaskKey, posted: PostedReview) {
    return TaskCheckpointModel.updateOne(
      { requester, taskId },
      { $set: posted },
    );
  }

  public saveChanges({ requester, taskId }: TaskKey, changes: Change[]) {
    return TaskCheckpointModel.updateOne(
      { requester, taskId },
      { $set: { changes } },
    );
  }

  public remove({ requester, taskId }: TaskKey) {
    return TaskCheckpointModel.deleteOne({ requester, taskId });
  }
}

export const TaskCheckpointCommands = new Commands();
