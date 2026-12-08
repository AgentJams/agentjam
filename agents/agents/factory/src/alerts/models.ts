import { modelOptions, prop, Severity } from "@typegoose/typegoose";
import { Schema } from "mongoose";
import { database } from "../database/models.js";
import type { TelemetryProvider } from "../telemetry/types.js";
import type { AlertSubscription } from "./types.js";

/**
 * A schedule's watch from an earlier version of the factory, which subscribed its own webhook at the provider.
 * The SDK's triggers keep nothing here, so a schedule's watch is removed with that subscription when it activates.
 */
@modelOptions({
  schemaOptions: { collection: "alertWatches", timestamps: true },
  options: { allowMixed: Severity.ALLOW },
})
export class AlertWatch {
  @prop({ required: true, unique: true, type: String })
  public scheduleId!: string;

  @prop({ required: true, type: String })
  public provider!: TelemetryProvider;

  @prop({ required: true, type: Schema.Types.Mixed })
  public config!: Record<string, string>;

  @prop({ type: Schema.Types.Mixed })
  public subscription?: AlertSubscription;
}

export const AlertWatchModel = database.model(AlertWatch);
