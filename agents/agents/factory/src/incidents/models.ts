import { index, modelOptions, prop } from "@typegoose/typegoose";
import type { Confidence } from "../coder/types.js";
import { database } from "../database/models.js";
import { INCIDENT_SOURCES, INCIDENT_STATUSES } from "./constants.js";
import type { IncidentSource, IncidentStatus } from "./types.js";

@modelOptions({ schemaOptions: { collection: "incidents", timestamps: true } })
@index({ principal: 1, sourceKeys: 1 }, { unique: true })
@index({ principal: 1, repository: 1, status: 1, updatedAt: -1 })
@index({ principal: 1, repository: 1, fingerprint: 1 })
@index({ principal: 1, repository: 1, alertKey: 1 })
export class Incident {
  @prop({ required: true, type: String })
  public principal!: string;

  @prop({ required: true, type: String })
  public repository!: string;

  @prop({ required: true, type: String, enum: INCIDENT_SOURCES })
  public source!: IncidentSource;

  @prop({ required: true, type: () => [String] })
  public sourceKeys!: string[];

  @prop({ required: true, type: String })
  public title!: string;

  @prop({ required: true, type: String, enum: INCIDENT_STATUSES })
  public status!: IncidentStatus;

  @prop({ required: true, type: Number, default: 1 })
  public occurrences!: number;

  @prop({ type: String })
  public fingerprint?: string;

  @prop({ type: String })
  public errorType?: string;

  @prop({ type: String })
  public alertKey?: string;

  @prop({ type: String })
  public rootCause?: string;

  @prop({ type: String })
  public confidence?: Confidence;

  @prop({ type: String })
  public issueUrl?: string;

  @prop({ type: String })
  public pullRequestUrl?: string;

  @prop({ type: String })
  public failure?: string;

  @prop({ type: Date })
  public lastReportedAt?: Date;

  @prop({ type: Date })
  public mergedAt?: Date;

  @prop({ type: Date })
  public verifiedAt?: Date;

  @prop({ type: Date })
  public recurredAt?: Date;

  @prop({ type: String })
  public observabilityPullRequestUrl?: string;

  public createdAt!: Date;

  public updatedAt!: Date;
}

export const IncidentModel = database.model(Incident);
