import { modelOptions, prop } from "@typegoose/typegoose";
import { database } from "../database/models.js";
import { FEATURE_BUILD_STATUSES } from "./constants.js";
import type { FeatureBuildStatus } from "./types.js";

export class FeatureRow {
  @prop({ required: true, type: String })
  public id!: string;

  @prop({ required: true, type: String })
  public text!: string;
}

export class FeatureStep {
  @prop({ required: true, type: String })
  public title!: string;

  @prop({ required: true, type: String })
  public description!: string;

  @prop({ required: true, type: () => [FeatureRow], default: [], _id: false })
  public rows!: FeatureRow[];

  @prop({ type: String })
  public pullRequestUrl?: string;

  @prop({ type: Number })
  public pullRequestNumber?: number;
}

@modelOptions({
  schemaOptions: { collection: "featureBuilds", timestamps: true },
})
export class FeatureBuild {
  @prop({ required: true, unique: true, type: String })
  public taskId!: string;

  @prop({ required: true, index: true, type: String })
  public principal!: string;

  @prop({ required: true, type: String })
  public repository!: string;

  @prop({ required: true, type: String })
  public title!: string;

  @prop({ required: true, type: String, enum: FEATURE_BUILD_STATUSES })
  public status!: FeatureBuildStatus;

  @prop({ type: String })
  public summary?: string;

  @prop({ type: String })
  public notes?: string;

  @prop({ required: true, type: () => [String], default: [] })
  public openQuestions!: string[];

  @prop({ required: true, type: () => [FeatureStep], default: [], _id: false })
  public steps!: FeatureStep[];

  // INVARIANT: the steps after the first `replanned` pull requests were planned again from the code
  // those pull requests left, so a resumed attempt plans again only after the ones that weren't.
  @prop({ required: true, type: Number, default: 0 })
  public replanned!: number;

  @prop({ type: String })
  public failure?: string;

  public createdAt!: Date;

  public updatedAt!: Date;
}

export const FeatureBuildModel = database.model(FeatureBuild);
