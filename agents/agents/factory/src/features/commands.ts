import type { Types } from "mongoose";
import { FeatureBuildModel } from "./models.js";
import type {
  FeatureBuildRecord,
  FeatureBuildStart,
  FeatureBuildStatus,
  FeaturePlan,
  OpenedPullRequest,
  StoredFeatureStep,
} from "./types.js";

class Commands {
  public open(
    taskId: string,
    { principal, repository, title }: FeatureBuildStart,
  ): Promise<FeatureBuildRecord> {
    return FeatureBuildModel.findOneAndUpdate(
      { taskId },
      {
        $setOnInsert: { principal, repository, title, status: "planning" },
      },
      { upsert: true, returnDocument: "after" },
    )
      .orFail()
      .lean();
  }

  public savePlan(
    id: Types.ObjectId,
    { summary, notes, openQuestions, steps }: FeaturePlan,
  ): Promise<FeatureBuildRecord> {
    return FeatureBuildModel.findByIdAndUpdate(
      id,
      {
        $set: {
          summary,
          notes,
          openQuestions,
          steps,
          replanned: 0,
          status: "building",
        },
      },
      { returnDocument: "after" },
    )
      .orFail()
      .lean();
  }

  public saveReplan(
    id: Types.ObjectId,
    replanned: number,
    steps?: StoredFeatureStep[],
  ): Promise<FeatureBuildRecord> {
    return FeatureBuildModel.findByIdAndUpdate(
      id,
      { $set: { replanned, ...(steps === undefined ? {} : { steps }) } },
      { returnDocument: "after" },
    )
      .orFail()
      .lean();
  }

  public recordPullRequest(
    id: Types.ObjectId,
    step: number,
    { url, number }: OpenedPullRequest,
  ): Promise<FeatureBuildRecord> {
    return FeatureBuildModel.findByIdAndUpdate(
      id,
      {
        $set: {
          [`steps.${step}.pullRequestUrl`]: url,
          [`steps.${step}.pullRequestNumber`]: number,
        },
      },
      { returnDocument: "after" },
    )
      .orFail()
      .lean();
  }

  public mark(
    id: Types.ObjectId,
    status: FeatureBuildStatus,
    failure?: string,
  ) {
    return FeatureBuildModel.updateOne(
      { _id: id },
      failure === undefined
        ? { $set: { status }, $unset: { failure: true } }
        : { $set: { status, failure } },
    );
  }
}

export const FeatureBuildCommands = new Commands();
