import { index, modelOptions, prop } from "@typegoose/typegoose";
import { database } from "../database/models.js";
import {
  HANDLED_FEEDBACK_TTL_SECONDS,
  WATCH_TTL_SECONDS,
} from "./constants.js";

@modelOptions({
  schemaOptions: { collection: "reviewWatches", timestamps: true },
})
@index({ requester: 1, scheduleId: 1 }, { unique: true })
@index({ repositoryId: 1, pullRequest: 1 })
@index({ requester: 1, pullRequest: 1 })
@index({ updatedAt: 1 }, { expireAfterSeconds: WATCH_TTL_SECONDS })
export class ReviewWatch {
  @prop({ required: true, type: String })
  public requester!: string;

  @prop({ required: true, type: String })
  public scheduleId!: string;

  @prop({ required: true, type: String })
  public principal!: string;

  @prop({ required: true, type: String })
  public repository!: string;

  @prop({ type: Number })
  public repositoryId?: number;

  @prop({ required: true, type: Number })
  public pullRequest!: number;

  @prop({ required: true, type: Date })
  public nextCheckAt!: Date;

  @prop({ required: true, type: Date })
  public activeAt!: Date;

  @prop({ required: true, type: Number, default: 0 })
  public round!: number;

  @prop({ type: Date })
  public roundStartedAt?: Date;

  @prop({ type: Date })
  public endedAt?: Date;

  @prop({ type: Date })
  public expiresAt?: Date;

  @prop({ type: () => [String], default: [] })
  public rounds!: string[];
}

@modelOptions({
  schemaOptions: { collection: "handledFeedback", timestamps: true },
})
@index({ principal: 1, repositoryId: 1, pullRequest: 1 }, { unique: true })
@index({ updatedAt: 1 }, { expireAfterSeconds: HANDLED_FEEDBACK_TTL_SECONDS })
export class HandledFeedback {
  @prop({ required: true, type: String })
  public principal!: string;

  @prop({ required: true, type: Number })
  public repositoryId!: number;

  @prop({ required: true, type: Number })
  public pullRequest!: number;

  @prop({ type: () => [String], default: [] })
  public commentIds!: string[];
}

export const ReviewWatchModel = database.model(ReviewWatch);

export const HandledFeedbackModel = database.model(HandledFeedback);
