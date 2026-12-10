import { index, modelOptions, prop, Severity } from "@typegoose/typegoose";
import { Schema } from "mongoose";
import { database } from "../database/models.js";
import type { TelemetryProvider } from "../telemetry/types.js";
import { INVESTIGATION_TTL_SECONDS } from "./constants.js";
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

/** An investigation an alert started, which counts against its principal's limits on the repository. */
@modelOptions({ schemaOptions: { collection: "alertInvestigations" } })
@index({ principal: 1, repository: 1, startedAt: -1 })
@index({ startedAt: 1 }, { expireAfterSeconds: INVESTIGATION_TTL_SECONDS })
export class AlertInvestigation {
  @prop({ required: true, type: String })
  public principal!: string;

  @prop({ required: true, type: String })
  public repository!: string;

  @prop({ required: true, type: Date })
  public startedAt!: Date;
}

export const AlertInvestigationModel = database.model(AlertInvestigation);

/** The scope an active alert schedule watches, which its runs read the other firing alerts of the scope by. */
@modelOptions({
  schemaOptions: { collection: "alertScopes", timestamps: true },
})
export class AlertScope {
  @prop({ required: true, unique: true, type: String })
  public scheduleId!: string;

  @prop({ required: true, type: String })
  public scope!: string;
}

export const AlertScopeModel = database.model(AlertScope);
