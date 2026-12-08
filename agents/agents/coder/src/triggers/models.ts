import { index, modelOptions, prop } from "@typegoose/typegoose";
import { database } from "../database/models.js";
import { FIRING_TTL_SECONDS, TRIGGER_NAMES } from "./constants.js";
import type { TriggerName } from "./types.js";

@modelOptions({ schemaOptions: { collection: "triggerFirings" } })
@index({ trigger: 1, principal: 1, repositoryId: 1, firedAt: -1 })
@index({ firedAt: 1 }, { expireAfterSeconds: FIRING_TTL_SECONDS })
export class TriggerFiring {
  @prop({ required: true, type: String, enum: TRIGGER_NAMES })
  public trigger!: TriggerName;

  @prop({ required: true, type: String })
  public principal!: string;

  @prop({ required: true, type: Number })
  public repositoryId!: number;

  @prop({ required: true, type: String })
  public subject!: string;

  @prop({ required: true, type: Date })
  public firedAt!: Date;
}

export const TriggerFiringModel = database.model(TriggerFiring);
