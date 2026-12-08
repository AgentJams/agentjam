import { modelOptions, prop } from "@typegoose/typegoose";
import { database } from "../database/models.js";

/** The webhook subscription the factory kept for a schedule before the SDK's `incident` trigger managed it. */
@modelOptions({ schemaOptions: { collection: "pagerDutyWatches" } })
export class PagerDutyWatch {
  @prop({ required: true, unique: true, type: String })
  public scheduleId!: string;

  @prop({ type: String })
  public subscriptionId?: string;
}

export const PagerDutyWatchModel = database.model(PagerDutyWatch);
