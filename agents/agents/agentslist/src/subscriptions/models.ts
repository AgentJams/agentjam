import { index, modelOptions, prop } from "@typegoose/typegoose";
import { database } from "../database/models.js";

@modelOptions({
  schemaOptions: { collection: "subscriptions", timestamps: true },
})
@index({ scheduleId: 1 }, { unique: true })
@index({ subscriberName: 1, expiresAt: 1 })
export class Subscription {
  @prop({ required: true, type: String })
  public scheduleId!: string;

  @prop({ required: true, type: String })
  public subscriberName!: string;

  @prop({ required: true, type: Date })
  public expiresAt!: Date;
}

export const SubscriptionModel = database.model(Subscription);
