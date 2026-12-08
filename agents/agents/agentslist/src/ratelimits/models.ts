import { index, modelOptions, prop } from "@typegoose/typegoose";
import { database } from "../database/models.js";
import { RATE_EVENT_TTL_SECONDS } from "./constants.js";

@modelOptions({
  schemaOptions: {
    collection: "rate_events",
    timestamps: { createdAt: true, updatedAt: false },
  },
})
@index({ agentName: 1, bucket: 1, createdAt: 1 })
@index({ createdAt: 1 }, { expireAfterSeconds: RATE_EVENT_TTL_SECONDS })
export class RateEvent {
  @prop({ required: true, type: String })
  public agentName!: string;

  @prop({ required: true, type: String })
  public bucket!: string;

  public createdAt!: Date;
}

export const RateEventModel = database.model(RateEvent);
