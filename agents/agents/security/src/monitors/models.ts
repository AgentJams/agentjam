import { modelOptions, prop } from "@typegoose/typegoose";
import { database } from "../database/models.js";

/**
 * The attack surface a monitoring schedule's last run recorded, which its next run is compared with.
 */
@modelOptions({
  schemaOptions: { collection: "surfaceSnapshots", timestamps: true },
})
export class SurfaceSnapshot {
  @prop({ required: true, unique: true, type: String })
  public scheduleId!: string;

  @prop({ required: true, type: String })
  public principal!: string;

  @prop({ required: true, type: String })
  public origin!: string;

  /** The snapshot as `sec monitor` wrote it, kept as text so it is handed back unchanged. */
  @prop({ required: true, type: String })
  public snapshot!: string;
}

export const SurfaceSnapshotModel = database.model(SurfaceSnapshot);
