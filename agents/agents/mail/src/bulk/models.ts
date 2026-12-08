import { index, modelOptions, prop } from "@typegoose/typegoose";
import { database } from "../database/models.js";
import type {
  MailChangeAction,
  MailProvider,
  OutlookSearchFolder,
} from "../mail/types.js";
import { BULK_PLAN_TTL_MS } from "./constants.js";
import type { BulkPlanStatus } from "./types.js";

@modelOptions({ schemaOptions: { _id: false } })
class BulkChange {
  @prop({ type: String, required: true })
  public action!: MailChangeAction;

  @prop({ type: Boolean })
  public read?: boolean;

  @prop({ type: [String], default: undefined })
  public labels?: string[];
}

@modelOptions({ schemaOptions: { _id: false } })
class BulkReversal {
  @prop({ type: String, required: true })
  public messageId!: string;

  @prop({ type: String })
  public folder?: string;

  @prop({ type: Boolean })
  public read?: boolean;

  @prop({ type: [String], default: undefined })
  public addLabels?: string[];

  @prop({ type: [String], default: undefined })
  public removeLabels?: string[];
}

@modelOptions({ schemaOptions: { _id: false } })
class BulkCounts {
  @prop({ type: Number, required: true })
  public changed!: number;

  @prop({ type: Number, required: true })
  public unchanged!: number;

  @prop({ type: Number, required: true })
  public drafts!: number;

  @prop({ type: Number, required: true })
  public missing!: number;
}

@modelOptions({ schemaOptions: { collection: "bulk_plans" } })
@index({ planId: 1 }, { unique: true })
@index({ principal: 1, provider: 1, emailAddress: 1, previewedAt: -1 })
@index({ previewedAt: 1 }, { expireAfterSeconds: BULK_PLAN_TTL_MS / 1000 })
class BulkPlan {
  @prop({ type: String, required: true })
  public planId!: string;

  @prop({ type: String, required: true })
  public principal!: string;

  @prop({ type: String, required: true })
  public provider!: MailProvider;

  @prop({ type: String, required: true })
  public emailAddress!: string;

  @prop({ type: String, required: true })
  public query!: string;

  @prop({ type: String })
  public folder?: OutlookSearchFolder | undefined;

  @prop({ type: () => BulkChange, required: true })
  public change!: BulkChange;

  @prop({ type: [String], required: true })
  public messageIds!: string[];

  @prop({ type: String, default: "previewed" })
  public status!: BulkPlanStatus;

  @prop({ type: () => [BulkReversal], default: [] })
  public reversals!: BulkReversal[];

  @prop({ type: () => BulkCounts })
  public counts?: BulkCounts;

  @prop({ type: Date, required: true })
  public previewedAt!: Date;

  @prop({ type: Date })
  public appliedAt?: Date;

  @prop({ type: Date })
  public undoneAt?: Date;
}

export const BulkPlanModel = database.model(BulkPlan);
