import type { Acceptance } from "@agentjam/lib-harness";
import { index, modelOptions, prop, Severity } from "@typegoose/typegoose";
import { Schema } from "mongoose";
import { database } from "../database/models.js";
import type { OpenedPullRequest } from "../github/types.js";
import type { ReviewFile } from "../pi/types.js";
import type { SplitPullRequest } from "../splits/types.js";
import type { Change } from "../steering/types.js";
import { CHECKPOINT_TTL_SECONDS } from "./constants.js";

@modelOptions({
  schemaOptions: { collection: "taskCheckpoints", timestamps: true },
  options: { allowMixed: Severity.ALLOW },
})
@index({ requester: 1, taskId: 1 }, { unique: true })
@index({ updatedAt: 1 }, { expireAfterSeconds: CHECKPOINT_TTL_SECONDS })
export class TaskCheckpoint {
  @prop({ required: true, type: String })
  public requester!: string;

  @prop({ required: true, type: String })
  public taskId!: string;

  @prop({ required: true, type: String })
  public sandboxId!: string;

  @prop({ required: true, type: Date })
  public sandboxStartedAt!: Date;

  @prop({ type: String })
  public template?: string;

  @prop({ required: true, type: String })
  public baseSha!: string;

  @prop({ required: true, type: String })
  public checkoutSha!: string;

  @prop({ type: String })
  public pushedSha?: string;

  @prop({ type: String })
  public summary?: string;

  @prop({ type: () => [String], default: undefined })
  public notes?: string[];

  @prop({ type: Schema.Types.Mixed })
  public acceptance?: Acceptance;

  @prop({ type: String })
  public result?: string;

  @prop({ type: Schema.Types.Mixed })
  public pullRequest?: OpenedPullRequest;

  @prop({ type: String })
  public reviewUrl?: string;

  @prop({ type: Schema.Types.Mixed })
  public review?: ReviewFile;

  @prop({ type: () => [Schema.Types.Mixed], default: undefined })
  public changes?: Change[];

  @prop({ type: () => [Schema.Types.Mixed], default: undefined })
  public pullRequests?: SplitPullRequest[];
}

export const TaskCheckpointModel = database.model(TaskCheckpoint);
