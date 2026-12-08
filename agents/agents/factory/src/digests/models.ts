import { index, modelOptions, prop } from "@typegoose/typegoose";
import { database } from "../database/models.js";
import { INCIDENT_STATUSES } from "../incidents/constants.js";
import type { IncidentStatus } from "../incidents/types.js";

@modelOptions({ schemaOptions: { _id: false } })
export class DigestGroup {
  @prop({ required: true, type: String })
  public key!: string;

  @prop({ required: true, type: Number })
  public incidents!: number;

  @prop({ required: true, type: Number })
  public reports!: number;

  @prop({ required: true, type: String, enum: INCIDENT_STATUSES })
  public status!: IncidentStatus;

  @prop({ required: true, type: Boolean })
  public recurring!: boolean;

  @prop({ required: true, type: Boolean })
  public noisy!: boolean;
}

// INVARIANT: a principal's repository has one stored digest, the latest, which the next digest
// compares itself with to report only what changed.
@modelOptions({ schemaOptions: { collection: "digests", timestamps: true } })
@index({ principal: 1, repository: 1 }, { unique: true })
export class Digest {
  @prop({ required: true, type: String })
  public principal!: string;

  @prop({ required: true, type: String })
  public repository!: string;

  @prop({ required: true, type: Date })
  public digestedAt!: Date;

  @prop({ required: true, type: () => [DigestGroup] })
  public groups!: DigestGroup[];

  public createdAt!: Date;

  public updatedAt!: Date;
}

export const DigestModel = database.model(Digest);
