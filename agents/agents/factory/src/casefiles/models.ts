import { index, modelOptions, prop } from "@typegoose/typegoose";
import mongoose, { type Types } from "mongoose";
import { database } from "../database/models.js";
import { HYPOTHESIS_STATUSES } from "../investigation/constants.js";
import type { HypothesisStatus } from "../investigation/types.js";

export class StoredRootCause {
  @prop({ required: true, type: String })
  public statement!: string;

  @prop({ required: true, type: String })
  public query!: string;

  @prop({ required: true, type: String })
  public output!: string;
}

export class StoredHypothesis {
  @prop({ required: true, type: String })
  public id!: string;

  @prop({ required: true, type: String })
  public statement!: string;

  @prop({ required: true, type: String, enum: HYPOTHESIS_STATUSES })
  public status!: HypothesisStatus;

  @prop({ type: String })
  public query?: string | null;

  @prop({ type: String })
  public result?: string | null;

  @prop({ type: String })
  public output?: string;

  @prop({ type: String })
  public rejection?: string;
}

/** What the evidence investigation of one incident found, kept so later work starts from it. */
@modelOptions({ schemaOptions: { collection: "casefiles", timestamps: true } })
@index({ incident: 1 }, { unique: true })
export class Casefile {
  @prop({ required: true, type: () => mongoose.Schema.Types.ObjectId })
  public incident!: Types.ObjectId;

  @prop({ required: true, type: String })
  public principal!: string;

  @prop({ required: true, type: String })
  public summary!: string;

  @prop({ required: true, type: Boolean })
  public forced!: boolean;

  @prop({ required: true, type: Boolean })
  public reviewed!: boolean;

  @prop({ type: () => StoredRootCause, _id: false })
  public rootCause?: StoredRootCause;

  @prop({
    required: true,
    type: () => [StoredHypothesis],
    default: [],
    _id: false,
  })
  public hypotheses!: StoredHypothesis[];

  @prop({ type: () => mongoose.Schema.Types.ObjectId })
  public archiveId?: Types.ObjectId;

  public createdAt!: Date;

  public updatedAt!: Date;
}

export const CasefileModel = database.model(Casefile);
