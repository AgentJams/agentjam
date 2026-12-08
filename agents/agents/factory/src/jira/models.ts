import { modelOptions, prop } from "@typegoose/typegoose";
import { database } from "../database/models.js";

@modelOptions({ schemaOptions: { collection: "jiraWatches" } })
export class JiraWatch {
  @prop({ required: true, unique: true, type: String })
  public scheduleId!: string;

  @prop({ required: true, type: String })
  public site!: string;

  @prop({ required: true, type: Date })
  public since!: Date;

  @prop({ required: true, type: Date })
  public checkedAt!: Date;
}

export const JiraWatchModel = database.model(JiraWatch);
