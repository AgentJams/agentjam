import { modelOptions, prop } from "@typegoose/typegoose";
import { database } from "../database/models.js";

@modelOptions({ schemaOptions: { collection: "mergeSchedules" } })
export class MergeSchedule {
  @prop({ required: true, unique: true, type: String })
  public scheduleId!: string;

  @prop({ type: String })
  public deploymentEnvironment?: string;
}

export const MergeScheduleModel = database.model(MergeSchedule);
